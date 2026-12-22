/**
 * Wire the expense library into checkin, called once at server boot from
 * instrumentation.ts. Binding touches no database: every port below reads lazily, inside a
 * request. Bound crossings: catalog reads, the org-event replay read and the reimbursement
 * status QuickBooks reads (bound on the receipt side). The QuickBooks reader and finance's reimbursee Vendor
 * search and create go through checkin's one guarded client (off = the reader throws, no Vendors).
 * The posting writer resolves per run: the guarded client and the books map's EXPENSE_PAYMENT
 * account, which finance also reads matches against. With either missing, or an account that is
 * neither a bank nor a credit card (finance is emailed), a drain answers "unbound". A daily sweep that
 * could not read every entry emails finance. Whatever the library sends out goes through checkin's outbound gateway, which
 * strips it to the surface's declared tiers. An expense closed with a rejected line, or a reimbursement sent to
 * the books, is emailed to the receipt's uploader and the person reimbursed (purchaseOutcomeMail.ts).
 */
import { configureExpense, QuickBooksNotConnectedError, reimburseeVendorId } from "@checkin/expense";
import { paymentTypeOf } from "@checkin/expense/qb-write";
import type { ExpensePosting, OutcomeMail, PeopleDirectory, QbReader, QbTxn, QbVendors, SignoffDirectory } from "@checkin/expense";
import { dollarsToCents } from "@checkin/money";
import { createVendor, type QboBill, type QboPurchase, type QboVendor } from "@checkin/quickbooks";
import type { PersonRoleKind, Prisma } from "@/generated/prisma/client";
import { catalogEventsSince, getOrg } from "@/lib/components/host";
import { budgetOwners, householdIds, householdOf, householdsOf, orgDay, orgDayStart, quickBooksAccounts } from "@/lib/components/ports";
import { catalogReader } from "@/lib/catalog/reader";
import { peopleWithoutAccount } from "@/lib/person/filters";
import { BOOKS_MAP_ROLE_LABELS } from "@/lib/finance/booksMapLabels";
import { getQuickBooks } from "@/lib/quickbooks/client";
import { outboundCall } from "@/security/outbound";
import { reportTo } from "@/lib/finishRun";

async function db() {
  return (await import("@/lib/prisma")).default;
}

async function eligibleSigner(): Promise<Prisma.PersonWhereInput> {
  return (await import("@/lib/finance/bucketApprovers")).eligibleSigner();
}

async function roleHolders(role: PersonRoleKind): Promise<number[]> {
  const rows = await (await db()).personRole.findMany({ where: { role, person: await eligibleSigner() }, select: { personId: true } });
  return rows.map((r) => r.personId);
}

/** A bucket's approvers are its owner and treasurers, set by the Board; an org-level bucket has none. */
export const signoff: SignoffDirectory = {
  async bucketApprovers(bucketId) {
    const { orgMembershipStatusBlocksLogin } = await import("@/lib/orgMembership");
    const bucket = await (await db()).budgetOwner.findUnique({
      where: { id: bucketId },
      select: {
        isOrgLevel: true,
        owner: { select: { id: true, household: { select: { orgMembership: { select: { status: true } } } } } },
        treasurers: { where: { person: await eligibleSigner() }, select: { personId: true } },
      },
    });
    if (!bucket) return { orgLevel: false, approvers: [], owner: null };
    if (bucket.isOrgLevel) return { orgLevel: true, approvers: [], owner: null };
    const owner = bucket.owner;
    // Row security returns an archived owner's household as null; an archived owner approves nothing.
    const ownerEligible = owner && owner.household !== null && !orgMembershipStatusBlocksLogin(owner.household.orgMembership?.status);
    const approvers = [...(ownerEligible ? [owner.id] : []), ...bucket.treasurers.map((t) => t.personId)];
    return { orgLevel: false, approvers: [...new Set(approvers)], owner: owner?.id ?? null };
  },

  async bucketsApprovedBy(personId) {
    return (await import("@/lib/finance/bucketApprovers")).bucketsApprovedBy(personId);
  },

  financeHolders: () => roleHolders("FINANCE"),
  boardMembers: () => roleHolders("BOARD"),

  householdOf,
  householdsOf,
  householdIds,

  async personExists(personId) {
    return (await (await db()).person.count({ where: { id: personId } })) > 0;
  },

  async liveIds(personIds) {
    return (await import("@/lib/person/mergeChain")).liveIdsOf(personIds);
  },

  async storedIdsOf(personId) {
    return (await import("@/lib/person/mergeChain")).storedIdsOf(personId);
  },

  async isOrgMember(personId) {
    const { isActiveOrgMember } = await import("@/lib/orgMembership");
    return isActiveOrgMember(personId);
  },

  withoutAccount: peopleWithoutAccount,

  async isAdult(personId) {
    const [{ isKnownAdult }, { orgToday }] = await Promise.all([import("@/lib/programAge"), import("@/lib/appSettings")]);
    const person = await (await db()).person.findFirst({ where: { id: personId }, select: { dateOfBirth: true, isDeclaredAdult: true, ageToCome: true } });
    return person !== null && isKnownAdult(person, await orgToday());
  },

  async searchAdults(query, limit) {
    const [{ isKnownAdult }, { orgToday }] = await Promise.all([import("@/lib/programAge"), import("@/lib/appSettings")]);
    const matches = await (await db()).person.findMany({
      where: { name: { contains: query, mode: "insensitive" }, household: { archivedAt: null } },
      select: { id: true, name: true, dateOfBirth: true, isDeclaredAdult: true, ageToCome: true },
      orderBy: [{ name: "asc" }, { id: "asc" }],
    });
    const today = await orgToday();
    return matches.filter((p) => isKnownAdult(p, today)).slice(0, limit).map(({ id, name }) => ({ personId: id, name }));
  },

  async possibleAdultsNamed(name) {
    const { possibleAdultsNamed } = await import("@/lib/person/sameName");
    return (await possibleAdultsNamed(await db(), name)).map(({ id, ...rest }) => ({ personId: id, ...rest }));
  },

  async addNonMemberAdult(name, actorId) {
    const { addNonMemberAdult } = await import("@/lib/person/ownHousehold");
    return (await addNonMemberAdult(await db(), name, actorId)).id;
  },
};

function qbTxn(t: QboPurchase | QboBill): QbTxn {
  return {
    id: t.Id,
    txnDate: t.TxnDate,
    totalCents: dollarsToCents(t.TotalAmt),
    accountRef: t.AccountRef?.value ?? null,
    vendorRef: (t.EntityRef ?? t.VendorRef)?.value ?? null,
  };
}

async function connectedQb() {
  const qb = await getQuickBooks();
  if (!qb) throw new QuickBooksNotConnectedError();
  return qb;
}

const qbReader: QbReader = {
  async purchasesBetween(from, to) {
    return (await (await connectedQb()).purchasesBetween(from, to)).map(qbTxn);
  },
  async billsBetween(from, to) {
    return (await (await connectedQb()).billsBetween(from, to)).map(qbTxn);
  },
  async billPaymentsBetween(from, to) {
    return (await (await connectedQb()).billPaymentsBetween(from, to)).map((p) => ({
      id: p.Id,
      txnDate: p.TxnDate,
      billIds: [...new Set((p.Line ?? []).flatMap((l) => l.LinkedTxn ?? []).filter((t) => t.TxnType === "Bill").map((t) => t.TxnId))],
    }));
  },
  async purchasesByIds(ids) {
    return (await (await connectedQb()).purchasesByIds(ids)).map(qbTxn);
  },
  async billsByIds(ids) {
    return (await (await connectedQb()).billsByIds(ids)).map((b) => ({
      id: b.Id,
      txnDate: b.TxnDate,
      balance: b.Balance ?? null,
      paymentIds: [...new Set((b.LinkedTxn ?? []).filter((t) => t.TxnType === "BillPayment").map((t) => t.TxnId))],
    }));
  },
  async billPaymentsByIds(ids) {
    return (await (await connectedQb()).billPaymentsByIds(ids)).map((p) => ({ id: p.Id, txnDate: p.TxnDate }));
  },
};

/** Finance's Vendor search, verify and create, through the guarded client (off = null). */
const qbVendors: QbVendors = {
  async open() {
    const qb = await getQuickBooks();
    if (!qb) return null;
    const option = (v: QboVendor) => ({ id: v.Id, displayName: v.DisplayName });
    return {
      search: async (text) => (await qb.vendorsMatching(text)).map(option),
      byId: async (id) => {
        const v = await qb.vendorById(id);
        return v ? option(v) : null;
      },
      findOrCreate: async (name, key) => {
        const v = await createVendor(qb, name, key);
        return { id: v.id, displayName: v.displayName, created: v.kind === "created" };
      },
    };
  },
};

const people: PeopleDirectory = {
  async nameOf(personId) {
    const person = await (await db()).person.findFirst({ where: { id: personId }, select: { name: true } });
    return person?.name ?? null;
  },
};

/** The card or bank account a non-reimbursement expense is paid from, as finance set it on the books map. */
async function paymentAccountId(): Promise<string | null> {
  return (await (await import("@/lib/finance/booksMap")).booksMap.accounts()).EXPENSE_PAYMENT ?? null;
}

/** The account an expense's tip books to, as finance set it on the books map. */
async function tipAccountId(): Promise<string | null> {
  return (await (await import("@/lib/finance/booksMap")).booksMap.accounts()).EXPENSE_TIP ?? null;
}

/** The account an expense's fee books to, as finance set it on the books map. */
async function feeAccountId(): Promise<string | null> {
  return (await (await import("@/lib/finance/booksMap")).booksMap.accounts()).EXPENSE_FEES ?? null;
}

/** Finance hears once about each refused account and type: the outbox keeps one row per key, across restarts and processes. */
async function alertRefusedAccount(accountId: string, accountType: string | undefined): Promise<void> {
  const { postToList } = await import("@/lib/emailOutbox");
  const { config } = await import("@/lib/config");
  try {
    await postToList("finance", "finance.expensePaymentAccount", {
      accountId,
      accountKind: accountType ? `a ${accountType} account` : "not in QuickBooks",
      actionLink: `${config.baseUrl()}/books-map`,
    }, `expense-payment-account-refused:${accountId}:${accountType ?? "missing"}`);
  } catch (err) {
    console.error("[expense] payment-account alert could not be written:", err);
  }
}

/** The daily orphan sweep read a full page, so an entry the app created may sit in QuickBooks unchecked. */
async function alertSweepIncomplete({ since }: { since: Date }): Promise<void> {
  const { postToList } = await import("@/lib/emailOutbox");
  const { config } = await import("@/lib/config");
  await postToList("finance", "finance.expenseSweepIncomplete", {
    since: since.toISOString().slice(0, 10),
    actionLink: `${config.baseUrl()}/expense/expenses`,
  });
}

type PostingResolution = { posting: ExpensePosting } | { missing: string; refused?: { accountId: string; accountType: string | undefined } };

/** Production is the client's own API environment, which the guard admits only on CHECKIN_ENV=prod. */
async function resolvePosting(): Promise<PostingResolution> {
  const accountId = await paymentAccountId();
  if (!accountId) return { missing: `no account picked for: ${BOOKS_MAP_ROLE_LABELS.EXPENSE_PAYMENT}` };
  const client = await getQuickBooks();
  if (!client) return { missing: "a QuickBooks connection" };
  const accountType = (await client.accountById(accountId))?.AccountType;
  const paymentType = paymentTypeOf(accountType);
  if (!paymentType) {
    const is = accountType ? `a ${accountType} account` : "not in QuickBooks";
    return { missing: `a Bank or Credit Card account for ${BOOKS_MAP_ROLE_LABELS.EXPENSE_PAYMENT} (the one picked is ${is})`, refused: { accountId, accountType } };
  }
  return { posting: { client, paymentAccountId: accountId, paymentType, tipAccountId: await tipAccountId(), feeAccountId: await feeAccountId(), prod: client.env === "production", sweepIncomplete: alertSweepIncomplete } };
}

async function posting(): Promise<ExpensePosting | null> {
  const resolved = await resolvePosting();
  if ("posting" in resolved) return resolved.posting;
  if (resolved.refused) await alertRefusedAccount(resolved.refused.accountId, resolved.refused.accountType);
  return null;
}

/** What expense posting lacks, in plain words; empty when it binds. Reads QuickBooks live. */
export async function expensePostingMissing(): Promise<string[]> {
  const resolved = await resolvePosting();
  return "posting" in resolved ? [] : [resolved.missing];
}

const outcomeMail: OutcomeMail = {
  async post(notice, to, idempotencyKey) {
    const { postPurchaseOutcome } = await import("@/lib/purchaseOutcomeMail");
    return postPurchaseOutcome(notice, to, idempotencyKey);
  },
};

export function configureRuntime(): void {
  configureExpense({
    onFailure: reportTo("expense"),
    org: getOrg,
    budgetOwners,
    signoff,
    catalog: catalogReader,
    catalogEvents: { eventsSince: catalogEventsSince },
    people,
    quickbooks: { reader: qbReader, refs: { paymentAccountId, vendorIdFor: reimburseeVendorId }, vendors: qbVendors, posting, accounts: quickBooksAccounts },
    outbound: outboundCall,
    outcomeMail,
    orgDay,
    orgDayStart,
  });
}
