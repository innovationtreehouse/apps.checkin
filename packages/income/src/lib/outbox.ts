import { MAX_CREATES_PER_RUN_CEILING, SWEEP_DAYS, appKeysOf, ownEntryOf, faultTextColumn, findOrCreate, isThrottled, retryNextRun, runDrain, postFailure, postFailureError, type BooksMapRole, type PostFailure, type PostingTurn, type FindOrCreateResult, type QuickBooksClient, type TxnWrite, type WaitingToPost, type WriteLine } from "@checkin/quickbooks";
import { asCents } from "@checkin/money";
import { db, isUniqueConstraintError } from "../db";
import type { PayoutReconciliation } from "../generated/prisma/client";
import { PayoutReconciliationStatus } from "../generated/prisma/enums";
import type { MirrorBalanceTxn, MirrorOrderLine, MirrorPayout, PayoutMirror, QbDeposit } from "../contract";
import { getIncomeConfig, incomeRuntime, orgDay, type IncomePosting } from "../runtime";
import { readIncomeSettings } from "../services/settingsService";
import { bucketProblems, checkBuckets, type BucketProblem } from "./buckets";
import { buildDepositLines } from "./deposit-lines";
import { expectedOf, type ExpectedDeposit } from "./intake";
import { toQbDeposit } from "./qb-deposits";
import type { IncomeAuditAction, TxClient } from "./audit";
import {
  BANK_ROLE,
  DEPOSIT_SOURCE,
  SHOPIFY_LINE_ROLES,
  bucketClasses,
  closedNote,
  isBenevity,
  roleAccounts,
  rowKey,
  type RoleAccounts,
} from "./sources";
import {
  RECON_KIND,
  RECON_ORIGIN,
  RECON_RESOLUTION,
  addDays,
  answeredEntryRef,
  audit,
  isClaimed,
  lockReconciliation,
  nextNote,
  matchWindow,
  postingOnAt,
  runReconcile,
  stampOf,
  windowDays,
  type ReconcileResult,
} from "./reconcile";

/** What one payout's turn through the outbox did; `throttled`: QuickBooks throttled it and the payout is as it was. */
export type PostOutcome = "posted" | "matched" | "queued" | "failed" | "throttled" | "waiting" | "over_cap" | "held";

export type PostCounts = Record<PostOutcome, number> & {
  /** The cap that stopped this drain with payouts still due, if one did. */
  capped: "count" | "cents" | null;
};

export interface DrainResult {
  reconcile: ReconcileResult;
  /**
   * "unbound": posting or the finance alert is not bound. "gated": the mirror is not declared
   * newest-wins. "unreadable": the books closing date could not be read. Nothing is created.
   */
  post: PostCounts | "unbound" | "gated" | "busy" | "unreadable";
}

/** WAITING and NEEDS_MAPPING rows are the drain's; POST_FAILED and OVER_CAP rows move only on finance's retry. */
export const isPostable = (r: Pick<PayoutReconciliation, "status" | "kind">) =>
  r.status === PayoutReconciliationStatus.WAITING ||
  (r.status === PayoutReconciliationStatus.OPEN &&
    (r.kind === RECON_KIND.POST_FAILED || r.kind === RECON_KIND.OVER_CAP || r.kind === RECON_KIND.NEEDS_MAPPING));

const isHeld = (r: Pick<PayoutReconciliation, "status" | "kind">) =>
  r.status === PayoutReconciliationStatus.OPEN && r.kind === RECON_KIND.NEEDS_MAPPING;

const isStuck = (r: Pick<PayoutReconciliation, "status" | "kind">) =>
  r.status === PayoutReconciliationStatus.OPEN && (r.kind === RECON_KIND.POST_FAILED || r.kind === RECON_KIND.OVER_CAP);

/** The fields a post or hold writes; the expected deposit is the handing lane's, written only by intake. */
type RowData = Partial<Omit<PayoutReconciliation, "expected">>;

type RowActor = { userId: number | null; username?: string; correlationId?: string };

/** A payout's sales: its transactions, their order lines, and finance's decision for each item that has one. */
interface PayoutSales {
  txns: MirrorBalanceTxn[];
  orderLines: MirrorOrderLine[];
  /** variantId → bucket id, or null for general income. An item with no entry is undecided. */
  categories: Map<string, number | null>;
  /** variantId → the QuickBooks account its sales book to. An item with no entry is undecided. */
  accounts: Map<string, string>;
  /** The books map's account for custom items; a sale of one waits while it is unset. */
  customItemsAccountId?: string;
  /** orderGid → the order's current subtotal. An order with no entry is not checked for missing lines. */
  subtotals: Map<string, number>;
}

async function payoutSales(orgId: string, payoutGid: string, mirror: PayoutMirror, roles: RoleAccounts): Promise<PayoutSales> {
  const txns = await mirror.transactions(payoutGid);
  const orderGids = [...new Set(txns.flatMap((t) => (t.orderGid ? [t.orderGid] : [])))];
  const [orderLines, subtotals] = orderGids.length ? await Promise.all([mirror.orderLines(orderGids), mirror.orderSubtotals(orderGids)]) : [[], []];
  const variantIds = [...new Set(orderLines.flatMap((l) => (l.variantId ? [l.variantId] : [])))];
  const mapped = await db.incomeItemCategory.findMany({ where: { orgId, variantId: { in: variantIds } } });
  return {
    txns,
    orderLines,
    categories: new Map(mapped.map((m) => [m.variantId, m.budgetOwnerId])),
    accounts: new Map(mapped.flatMap((m) => (m.quickBooksAccountId ? [[m.variantId, m.quickBooksAccountId] as const] : []))),
    customItemsAccountId: roles.SHOPIFY_CUSTOM_ITEMS,
    subtotals: new Map(subtotals.map((s) => [s.orderGid, s.subtotalCents])),
  };
}

/**
 * Whether an order's lines fall short of its subtotal, so the mirror lost at least one. Each line
 * counts its current units with its discount prorated, within a cent of rounding per line.
 * ponytail: a lost line passes once refunds take the subtotal down to the lines still held; compare against the original subtotal if the mirror ever keeps it.
 */
function missingLines(lines: MirrorOrderLine[], subtotalCents: number): boolean {
  const current = lines.reduce((s, l) => (l.quantity ? s + ((l.priceCents * l.quantity - l.discountCents) * l.currentQuantity) / l.quantity : s), 0);
  return current + lines.length < subtotalCents;
}

/**
 * Why a payout's deposit can't be built yet, naming its undecided items (no bucket choice or no
 * account), unusable buckets, custom items while their account is unset, and sales the mirror holds
 * no or only some lines for, or null when every sale has a usable decision. Custom items carry no
 * variant and book as general income. Orders are named by gid: an order's name can carry its
 * buyer's, and income keeps no record of who bought.
 */
export function mappingGap(sales: PayoutSales, problem: BucketProblem): string | null {
  const lined = new Set(sales.orderLines.map((l) => l.orderGid));
  const noLines = new Set<string>();
  const missing = new Set<string>();
  const noOrder = new Set<string>();
  for (const t of sales.txns) {
    if (!["charge", "refund"].includes(t.type.toLowerCase())) continue;
    if (!t.orderGid) noOrder.add(t.txnGid);
    else if (!lined.has(t.orderGid)) noLines.add(t.orderGid);
    else {
      const subtotal = sales.subtotals.get(t.orderGid);
      const orderGid = t.orderGid;
      if (subtotal !== undefined && missingLines(sales.orderLines.filter((l) => l.orderGid === orderGid), subtotal)) missing.add(orderGid);
    }
  }
  const undecided = new Set<string>();
  const broken = new Map<number, string>();
  let customUnmapped = false;
  for (const l of sales.orderLines) {
    if (!l.variantId) {
      customUnmapped ||= !sales.customItemsAccountId;
      continue;
    }
    if (!sales.categories.has(l.variantId) || !sales.accounts.has(l.variantId)) {
      undecided.add(l.variantId);
      continue;
    }
    const bucket = sales.categories.get(l.variantId);
    const issue = bucket == null ? undefined : problem(bucket);
    if (bucket != null && issue) broken.set(bucket, issue);
  }
  const parts = [
    ...(undecided.size ? [`undecided items: ${[...undecided].sort().join(", ")}`] : []),
    ...[...broken].sort(([a], [b]) => a - b).map(([id, issue]) => `bucket ${id} ${issue}`),
    ...(customUnmapped ? ["custom items: no account picked for Shopify: custom items"] : []),
    ...(noLines.size ? [`orders with no lines: ${[...noLines].sort().join(", ")}`] : []),
    ...(missing.size ? [`orders with missing lines: ${[...missing].sort().join(", ")}`] : []),
    ...(noOrder.size ? [`transactions with no order: ${[...noOrder].sort().join(", ")}`] : []),
  ];
  return parts.length ? parts.join("; ") : null;
}

const ORG_CURRENCY = "USD";

/** Why a payout can't be booked as the org's USD with no conversion, or null when it can; an unset currency counts as USD. */
export function currencyGap(payout: Pick<MirrorPayout, "currency">): string | null {
  const currency = payout.currency?.trim().toUpperCase() || ORG_CURRENCY;
  return currency === ORG_CURRENCY ? null : `payout currency "${currency}" is not ${ORG_CURRENCY}; only ${ORG_CURRENCY} payouts can be booked`;
}

/** What finance is told about a deposit with a line that names no account: one handed over before its lines named accounts or before fees reduced income. */
export const NO_LINE_ACCOUNT =
  "handed over before every line named its QuickBooks account (the giving-platform account rules, or fees taken from income), so the app can't tell which accounts it books to; book it by hand or skip it";

/** Why a Benevity deposit can't be built yet: a line without its account, or its unusable buckets; null when it can. */
export function expectedGap(expected: ExpectedDeposit, problem: BucketProblem): string | null {
  if (expected.lines.some((l) => l.accountId === undefined)) return NO_LINE_ACCOUNT;
  const broken = new Map<number, string>();
  for (const l of expected.lines) {
    const issue = l.budgetOwnerId == null ? undefined : problem(l.budgetOwnerId);
    if (l.budgetOwnerId != null && issue) broken.set(l.budgetOwnerId, issue);
  }
  return [...broken].sort(([a], [b]) => a - b).map(([id, issue]) => `bucket ${id} ${issue}`).join("; ") || null;
}

/** The books-map roles a row's deposit needs that the map leaves unset. A Benevity row needs only its bank: its lines name their accounts. */
export function missingRoles(row: Pick<PayoutReconciliation, "source" | "expected">, accounts: RoleAccounts): BooksMapRole[] {
  const roles = isBenevity(row) ? [expectedOf(row)?.bankRole ?? BANK_ROLE.benevity] : [BANK_ROLE.shopify, ...Object.values(SHOPIFY_LINE_ROLES)];
  return [...new Set(roles)].filter((r) => !accounts[r]);
}

/** Move a row under the lock when `from` still holds for it; otherwise return it unchanged. Null when busy. */
async function moveRow(
  orgId: string,
  id: number,
  wait: boolean,
  from: (r: PayoutReconciliation) => boolean,
  data: RowData,
  action: IncomeAuditAction,
  actor: RowActor & { reason?: string },
): Promise<PayoutReconciliation | null> {
  return db.$transaction(async (tx) => {
    if (!(await lockReconciliation(tx, orgId, wait))) return null;
    const current = await tx.payoutReconciliation.findUniqueOrThrow({ where: { id } });
    if (!from(current) || isClaimed(current)) return current;
    const saved = await tx.payoutReconciliation.update({ where: { id }, data });
    await audit(tx, orgId, action, current, saved, actor);
    return saved;
  });
}

/** The outcome a row that holds, or was left as it was, reports. */
const heldOutcome = (row: PayoutReconciliation) => ({ outcome: isHeld(row) ? ("held" as const) : ("waiting" as const), row });

/** Hold a payout as NEEDS_MAPPING, naming the gap. A row already held for the same gap is left as it is. */
function holdForMapping(
  orgId: string,
  id: number,
  gap: string,
  wait: boolean,
  actor: RowActor = { userId: null },
  postable: (r: PayoutReconciliation) => boolean = isPostable,
) {
  return moveRow(
    orgId,
    id,
    wait,
    (r) => postable(r) && !(isHeld(r) && r.reason === gap),
    { status: PayoutReconciliationStatus.OPEN, kind: RECON_KIND.NEEDS_MAPPING, reason: gap, qbFaultText: null, qbFirstFailedAt: null },
    "reconciliation.needs_mapping",
    { ...actor, reason: gap },
  );
}

/** What a deposit is built from: a payout's sales, or another lane's expected deposit. */
type DepositBasis = { payout: MirrorPayout; sales: PayoutSales } | { expected: ExpectedDeposit };

/**
 * The deposit income would create for a row. A payout's sale lines split by item account and bucket;
 * an expected deposit's lines are the lane's own, each on the account it names. Roles and Classes
 * resolve through the books map. Both sum to the row's net.
 */
async function depositWrite(payoutDate: string, basis: DepositBasis, accounts: RoleAccounts): Promise<TxnWrite> {
  const lines =
    "expected" in basis
      ? basis.expected.lines.map((l) => ({ accountId: l.accountId, role: l.role, budgetOwnerId: l.budgetOwnerId, amountCents: l.amountCents, description: l.description }))
      : buildDepositLines({ payoutNetCents: basis.payout.netCents, ...basis.sales }).map((l) => {
          if (l.account !== "income") return { ...l, accountId: undefined, role: SHOPIFY_LINE_ROLES[l.account], description: undefined };
          if (!l.accountId) throw new Error("a sale line has no QuickBooks account");
          return { ...l, accountId: l.accountId, role: undefined, description: undefined };
        });
  const bankRole = "expected" in basis ? basis.expected.bankRole : BANK_ROLE.shopify;

  const bucketed = lines.some((l) => l.budgetOwnerId !== null);
  const [owners, classes] = bucketed ? await Promise.all([getIncomeConfig().owners?.list() ?? [], bucketClasses()]) : [[], new Map<number, string>()];
  const buckets = new Map(owners.map((o) => [o.id, o]));
  const account = (role: string | undefined) => {
    const id = role && accounts[role as keyof RoleAccounts];
    if (!id) throw new Error(`the books-map role ${role} has no QuickBooks account`);
    return id;
  };
  return {
    entity: "Deposit",
    fields: {
      txnDate: payoutDate,
      depositToAccountId: account(bankRole),
      memo: "expected" in basis ? (basis.expected.memo ?? "Benevity disbursement") : "Shopify payout",
      lines: lines.map((l): WriteLine => {
        const base = { amountCents: asCents(l.amountCents), accountId: l.accountId ?? account(l.role), ...(l.description ? { description: l.description } : {}) };
        if (l.budgetOwnerId === null) return base;
        const bucket = buckets.get(l.budgetOwnerId);
        if (!bucket) throw new Error(`bucket ${l.budgetOwnerId} is not in the owner directory`);
        if (bucket.archivedAt) throw new Error(`bucket ${l.budgetOwnerId} is archived`);
        const classId = classes.get(l.budgetOwnerId);
        if (!classId) throw new Error(`bucket ${l.budgetOwnerId} has no QuickBooks Class`);
        return { ...base, classId };
      }),
    },
  };
}

/** What the closed-books gate lets one post do. */
export interface PostGate {
  /** The last closed date, YYYY-MM-DD: nothing dated on or before it is created. */
  closedThrough: string;
  /** True when the app may create the payout's deposit without asking finance. */
  mayCreate: boolean;
}

export { CLOSED_NOTE } from "./sources";

/** What the created-since lookup found for a payout whose create may already have landed. */
export type OwnEntry =
  | { kind: "none" }
  | { kind: "found"; deposit: QbDeposit }
  | { kind: "held"; note: string }
  | { kind: "unsure"; note: string };

/**
 * Look for the deposit the app created for an attempted payout: every deposit QuickBooks
 * created since the first attempt, kept when its memo carries the payout's key. An entry
 * carrying more than one key is never taken as the payout's own. A voided deposit keeps its
 * memo at a zero total, so a $0 deposit is not the payout's own unless the payout nets to $0.
 * Throws when the read fails.
 */
export async function ownEntry(
  client: QuickBooksClient,
  orgId: string,
  row: Pick<PayoutReconciliation, "id" | "orgId" | "source" | "payoutGid" | "payoutNetCents">,
  since: Date,
): Promise<OwnEntry> {
  const found = ownEntryOf(await client.createdSince("Deposit", since), rowKey(row), row.payoutNetCents === 0);
  if (found.kind === "none") return found;
  if (found.kind === "unsure") {
    const why =
      found.reason === "fullPage" ? "QuickBooks returned a full page of new deposits"
      : found.reason === "manyKeys" ? `deposit ${found.entry.Id} carries more than one app key`
      : `deposits ${found.entries.map((e) => e.Id).join(", ")} carry its key`;
    return { kind: "unsure", note: `the app may already have booked this payout: ${why}` };
  }
  const own = found.entry;
  const holder = await db.payoutReconciliation.findUnique({ where: { orgId_depositId: { orgId, depositId: own.Id } }, select: { id: true } });
  if (holder && holder.id !== row.id) return { kind: "held", note: `app entry ${own.Id} is held by payout ${holder.id}` };
  return { kind: "found", deposit: toQbDeposit(own) };
}

const RECHECK_MS = 3000;

/**
 * Look for the deposit of a create that got no answer: at once, and once more after a pause when
 * QuickBooks shows none, since a new entry can take a moment to appear. A look that fails is not
 * repeated and counts as finding none, so the create's own failure stands.
 */
async function lookAfterLostAnswer(posting: IncomePosting, orgId: string, row: PayoutReconciliation): Promise<OwnEntry> {
  if (!row.qbCreateAttemptedAt) return { kind: "none" };
  try {
    const first = await ownEntry(posting.client, orgId, row, row.qbCreateAttemptedAt);
    if (first.kind !== "none") return first;
    await new Promise((r) => setTimeout(r, posting.recheckMs ?? RECHECK_MS));
    return await ownEntry(posting.client, orgId, row, row.qbCreateAttemptedAt);
  } catch {
    return { kind: "none" };
  }
}

type PostResult = FindOrCreateResult | { kind: "own"; deposit: QbDeposit } | { kind: "conflict"; note: string } | { kind: "throttled" };

/** Whether two reads of a row carry the same deposit: its date, net and expected lines. */
const sameDeposit = (a: PayoutReconciliation, b: PayoutReconciliation) =>
  a.payoutDate === b.payoutDate && a.payoutNetCents === b.payoutNetCents && JSON.stringify(expectedOf(a)) === JSON.stringify(expectedOf(b));

/** A deposit the post saw, held as created (its key) or matched. */
function holdingData(d: QbDeposit, origin: string): RowData {
  return {
    status: origin === RECON_ORIGIN.CREATED ? PayoutReconciliationStatus.POSTED : PayoutReconciliationStatus.MATCHED,
    kind: null,
    resolution: RECON_RESOLUTION.AUTO,
    origin,
    reason: null,
    qbFaultText: null,
    qbNote: null,
    depositId: d.id,
    depositTxnDate: d.txnDate,
    depositTotalCents: d.totalCents,
  };
}

/**
 * One payout's turn through the outbox, in three steps. Claim: a short transaction marks the
 * payout as being posted, unless its deposit changed since the write was built, and, when the gate
 * lets it create, stamps its first attempt. Call, outside any transaction: an
 * attempted payout first looks for its own deposit by key; otherwise findOrCreate matches,
 * then creates when `gate` allows. A create that times out or gets a network error or 5xx is
 * looked for by key in the same turn, and is never sent again in it. Settle: a new transaction
 * saves the result only while the claim is still this post's. found → link (POSTED when it carries
 * the payout's key); own deposit found by the lookup → POSTED at the payout's net; created → POSTED;
 * ambiguous or a lookup conflict → finance's queue; failed → POST_FAILED, except
 * on the drain, a first timeout, network error or 5xx since the last post that did not fail, which
 * leaves the payout as it was for the next run;
 * closed or needs-finance → NO_DEPOSIT, finance books it or skips it. A payout not in USD, or with an
 * undecided item, unusable bucket or sale missing lines, holds as NEEDS_MAPPING first. Returns null when another
 * holder has the reconcile lock and `wait` is off. `book` admits a NO_DEPOSIT payout.
 */
export async function postPayout(
  orgId: string,
  id: number,
  gate: PostGate,
  wait: boolean,
  opts: { actor?: RowActor; problem?: BucketProblem; sales?: PayoutSales; book?: boolean; accounts?: RoleAccounts; benevityWindowDays?: number; drain?: boolean } = {},
): Promise<{ outcome: PostOutcome; row: PayoutReconciliation } | null> {
  const actor = opts.actor ?? { userId: null };
  // Only the drain's own post leaves a transient failure for its next run; a person's retry answers at once.
  const retryLater = (f: PostFailure, transientFailures: number) => !!opts.drain && retryNextRun(f.failure, transientFailures);
  const { mirror, posting } = getIncomeConfig();
  if (!posting) throw new Error("income posting is not enabled");
  const postable = (r: PayoutReconciliation) =>
    isPostable(r) || (!!opts.book && r.status === PayoutReconciliationStatus.OPEN && r.kind === RECON_KIND.NO_DEPOSIT);
  const row = await db.payoutReconciliation.findUniqueOrThrow({ where: { id } });
  if (!postable(row)) return { outcome: "waiting", row };

  const accounts = opts.accounts ?? (await roleAccounts());
  let basis: DepositBasis;
  let gap: string | null;
  const expected = expectedOf(row);
  if (isBenevity(row)) {
    if (!expected) throw new Error(`Benevity row ${id} has no expected deposit`);
    basis = { expected };
    gap = expectedGap(expected, opts.problem ?? (await bucketProblems(orgId)));
  } else {
    // A Shopify payout is booked only from a newest-wins mirror's API row, still paid at the net it was queued with.
    if (!mirror || !posting.mirrorNewestWins) throw new Error("income posting is not enabled");
    const payout = await mirror.payout(row.payoutGid);
    if (payout?.status !== "paid" || payout.source !== "api" || payout.netCents !== row.payoutNetCents) {
      return { outcome: "waiting", row };
    }
    const sales = opts.sales ?? (await payoutSales(orgId, payout.payoutGid, mirror, accounts));
    basis = { payout, sales };
    gap = currencyGap(payout) ?? mappingGap(sales, opts.problem ?? (await bucketProblems(orgId)));
  }
  if (gap) {
    const held = await holdForMapping(orgId, id, gap, wait, actor, postable);
    return held && heldOutcome(held);
  }
  // A row whose roles finance has not mapped waits, as an unbound lane does.
  if (missingRoles(row, accounts).length) return { outcome: "waiting", row };

  const window = matchWindow(row.payoutDate, row.source, opts.benevityWindowDays ?? (await readIncomeSettings(db, orgId)).benevityMatchWindowDays);
  let write: TxnWrite | null = null;
  let buildErr: unknown;
  try {
    write = await depositWrite(row.payoutDate, basis, accounts);
  } catch (e) {
    buildErr = e;
  }

  const claimedAt = new Date();
  const claim = await db.$transaction(async (tx) => {
    if (!(await lockReconciliation(tx, orgId, wait))) return null;
    const current = await tx.payoutReconciliation.findUniqueOrThrow({ where: { id } });
    if (!postable(current) || isClaimed(current, claimedAt.getTime())) return { row: current, attempted: undefined };
    // The write was built from `row`; a deposit handed over again since then waits for the next turn to rebuild it.
    if (!sameDeposit(current, row)) return { row: current, attempted: undefined };
    // Only a post that may create marks the attempt: one that can only match leaves nothing to find later.
    const mayLand = gate.mayCreate && current.payoutDate > gate.closedThrough;
    const claimed = await tx.payoutReconciliation.update({
      where: { id },
      data: {
        postClaimedAt: claimedAt,
        qbCreateAttemptedAt: current.qbCreateAttemptedAt ?? (mayLand ? claimedAt : null),
        // This write moves updatedAt, so a stuck payout with no first-failure time takes the one it was listed with.
        qbFirstFailedAt: isStuck(current) ? (current.qbFirstFailedAt ?? current.updatedAt) : null,
      },
    });
    return { row: claimed, attempted: current.qbCreateAttemptedAt };
  });
  if (!claim) return null;
  if (claim.attempted === undefined) return { outcome: "waiting", row: claim.row };
  const claimed = claim.row;

  let result: PostResult;
  if (!write) {
    result = { kind: "failed", ...postFailure(buildErr) };
  } else {
    let own: OwnEntry | "throttled" = { kind: "none" };
    let lookupFailed: PostFailure | null = null;
    if (claim.attempted) {
      try {
        own = await ownEntry(posting.client, orgId, claimed, claim.attempted);
      } catch (e) {
        const f = postFailure(e);
        // A transient failure with a retry left waits for the next run, which looks again.
        if (!f.throttled && retryLater(f, claimed.qbTransientFailures)) lookupFailed = f;
        else own = f.throttled ? "throttled" : { kind: "unsure", note: `the app may already have booked this payout; the lookup failed: ${f.error}` };
      }
    }
    if (lookupFailed) {
      result = { kind: "failed", ...lookupFailed };
    } else if (own === "throttled") {
      result = { kind: "throttled" };
    } else if (own.kind === "found") {
      result = { kind: "own", deposit: own.deposit };
    } else if (own.kind !== "none") {
      result = { kind: "conflict", note: own.note };
    } else {
      const [held, excluded] = await Promise.all([
        db.payoutReconciliation.findMany({ where: { orgId, depositId: { not: null } }, select: { depositId: true } }),
        db.incomeQbMatchExclusion.findMany({ where: { orgId }, select: { qbTxnId: true } }),
      ]);
      result = await findOrCreate(posting.client, {
        write,
        key: rowKey(claimed),
        window,
        closedThrough: gate.closedThrough,
        mayCreate: gate.mayCreate,
        claimedIds: new Set(held.flatMap((h) => (h.depositId ? [h.depositId] : []))),
        excludedIds: new Set(excluded.map((e) => e.qbTxnId)),
      });
      if (result.kind === "failed" && result.onCreate && result.failure === "system" && !result.throttled) {
        const landed = await lookAfterLostAnswer(posting, orgId, claimed);
        if (landed.kind === "found") result = { kind: "own", deposit: landed.deposit };
        else if (landed.kind !== "none") result = { kind: "conflict", note: landed.note };
      }
    }
  }

  // The window read for a found deposit runs before the settle transaction opens.
  if (result.kind === "failed" && result.throttled) result = { kind: "throttled" };
  let found: QbDeposit | null = null;
  if (result.kind === "found") {
    const foundId = result.id;
    try {
      [found] = (await posting.client.depositsBetween(window.from, window.to)).filter((x) => x.Id === foundId).map(toQbDeposit);
      if (!found) result = { kind: "failed", error: `deposit ${foundId} is not in the payout's window`, failure: "bug" };
    } catch (e) {
      if (!isThrottled(e)) throw e;
      result = { kind: "throttled" };
    }
  }

  // Reported only once the claim holds, so a post that lost the payout to another stays quiet.
  const reportFailed = (failure: PostFailure) =>
    incomeRuntime.failed("deposit-build", write ? postFailureError(failure) : buildErr, `payout reconciliation ${id}`);

  const settleIn = () => db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM payout_reconciliations WHERE id = ${id} FOR UPDATE`;
    const current = await tx.payoutReconciliation.findUniqueOrThrow({ where: { id } });
    if (current.postClaimedAt?.getTime() !== claimedAt.getTime()) {
      // Another post took the payout over; a deposit this one created is now finance's to void or link.
      if (result.kind !== "created") return { outcome: "waiting" as const, row: current };
      const note = `app entry ${result.id} may need voiding: its post lost the payout to another`;
      const saved = await tx.payoutReconciliation.update({ where: { id }, data: { qbNote: nextNote(current.qbNote, null, note) } });
      await audit(tx, orgId, "reconciliation.lost_claim", current, saved, { ...actor, reason: note });
      return { outcome: "failed" as const, row: saved };
    }

    // An outcome that sets a note keeps any warning about another stray app entry on the row.
    const settle = async (outcome: PostOutcome, action: IncomeAuditAction, data: RowData, reason?: string) => {
      const note = data.qbNote === undefined ? {} : { qbNote: nextNote(current.qbNote, data.depositId ?? null, data.qbNote) };
      const transient = outcome === "failed" ? {} : { qbTransientFailures: 0 };
      const saved = await tx.payoutReconciliation.update({ where: { id }, data: { qbFaultText: null, qbFirstFailedAt: null, ...transient, ...data, ...note, postClaimedAt: null } });
      await audit(tx, orgId, action, current, saved, { ...actor, reason });
      return { outcome, row: saved };
    };
    const toQueue = (kind: string, note: string | null) =>
      settle("queued", "reconciliation.opened", { status: PayoutReconciliationStatus.OPEN, kind, reason: null, qbNote: note }, note ?? undefined);

    switch (result.kind) {
      case "created":
        return settle("posted", "reconciliation.posted", {
          status: PayoutReconciliationStatus.POSTED,
          kind: null,
          resolution: RECON_RESOLUTION.AUTO,
          origin: RECON_ORIGIN.CREATED,
          reason: null,
          qbNote: null,
          depositId: result.id,
          depositTxnDate: write?.fields.txnDate ?? null,
          depositTotalCents: current.payoutNetCents,
        });
      case "own":
        // The total is the one expected, not the deposit's own, so reconcile raises a deposit at another amount.
        return settle("posted", "reconciliation.posted", { ...holdingData(result.deposit, RECON_ORIGIN.CREATED), depositTotalCents: current.payoutNetCents });
      case "found":
        if (!found) throw new Error("a found deposit was not read");
        return result.via === "key"
          ? settle("posted", "reconciliation.posted", holdingData(found, RECON_ORIGIN.CREATED))
          : settle("matched", "reconciliation.matched", holdingData(found, RECON_ORIGIN.MATCHED));
      case "ambiguous":
        return toQueue(RECON_KIND.AMBIGUOUS_DEPOSIT, null);
      case "conflict":
        return toQueue(RECON_KIND.AMBIGUOUS_DEPOSIT, result.note);
      case "closed":
        return toQueue(RECON_KIND.NO_DEPOSIT, closedNote(current, gate.mayCreate));
      case "needs-finance":
        return toQueue(RECON_KIND.NO_DEPOSIT, null);
      case "throttled":
        return { outcome: "throttled" as const, row: await tx.payoutReconciliation.update({ where: { id }, data: { postClaimedAt: null } }) };
      case "failed":
        // A build reads the app's own records, not QuickBooks, so its failure goes to finance with no retry.
        if (write && retryLater(result, current.qbTransientFailures)) {
          console.warn("[income] qb_post_retry_next_run", { id, requestId: result.requestId ?? null });
          const row = await tx.payoutReconciliation.update({ where: { id }, data: { postClaimedAt: null, qbTransientFailures: current.qbTransientFailures + 1 } });
          return { outcome: "waiting" as const, row };
        }
        // The post failed whether or not this update commits, so the report stands either way.
        reportFailed(result);
        return settle("failed", "reconciliation.post_failed", { status: PayoutReconciliationStatus.OPEN, kind: RECON_KIND.POST_FAILED, reason: failureNote(result), qbFaultText: faultTextColumn(result), qbFirstFailedAt: current.qbFirstFailedAt ?? new Date() }, result.error);
    }
  });

  try {
    return await settleIn();
  } catch (e) {
    // Another payout settled onto the same deposit first: finance decides, nothing more is booked.
    const depositId = result.kind === "own" ? result.deposit.id : result.kind === "found" || result.kind === "created" ? result.id : null;
    if (!isUniqueConstraintError(e) || depositId === null) throw e;
    const holder = await db.payoutReconciliation.findUnique({ where: { orgId_depositId: { orgId, depositId } }, select: { id: true } });
    result = { kind: "conflict", note: `deposit ${depositId} is already held by payout ${holder?.id ?? "unknown"}` };
    return settleIn();
  }
}

/** What finance reads on a failed post: a refusal's fault codes and request id, never the fault text; else the error. */
function failureNote(f: PostFailure): string {
  if (!f.codes) return f.error.slice(0, 500);
  const codes = f.codes.length ? `code ${f.codes.join(", ")}` : "no fault code";
  return `QuickBooks refused: ${codes} (request ${f.requestId ?? "unknown"})`;
}

/** Park a row larger than its source's per-run cents cap for finance; it is never auto-created. */
async function parkOverCap(orgId: string, id: number, netCents: number, maxCents: number): Promise<boolean> {
  const parked = await moveRow(
    orgId,
    id,
    false,
    (r) => r.status === PayoutReconciliationStatus.WAITING || isHeld(r),
    { status: PayoutReconciliationStatus.OPEN, kind: RECON_KIND.OVER_CAP, reason: null, qbFaultText: null, qbFirstFailedAt: new Date() },
    "reconciliation.over_cap",
    { userId: null, reason: `net ${netCents} cents is over the per-run cap of ${maxCents}` },
  );
  return parked !== null;
}

/** Stamp a source's switch-on the first time a drain posts it; a set stamp never moves. */
async function switchOn(orgId: string, source: string, now: Date): Promise<void> {
  await db.incomeOrgSettings.upsert({ where: { orgId }, create: { orgId }, update: {} });
  // Set only while null, in one statement, so overlapping runs never move it.
  if (source === DEPOSIT_SOURCE.BENEVITY) {
    await db.incomeOrgSettings.updateMany({ where: { orgId, benevityQbPostingOnAt: null }, data: { benevityQbPostingOnAt: now } });
  } else {
    await db.incomeOrgSettings.updateMany({ where: { orgId, qbPostingOnAt: null }, data: { qbPostingOnAt: now } });
  }
}

/**
 * The last closed date: QuickBooks' books closing date, or the org's day before switch-on when
 * none is set. Null when neither exists, so nothing may be created.
 */
export async function closedThroughOf(closeDate: string | null, onAt: Date): Promise<string>;
export async function closedThroughOf(closeDate: string | null, onAt: Date | null): Promise<string | null>;
export async function closedThroughOf(closeDate: string | null, onAt: Date | null): Promise<string | null> {
  return closeDate ?? (onAt ? addDays(await orgDay(onAt), -1) : null);
}

/**
 * Each payout the drain will create that is still waiting to post: first seen after its source
 * switched on and still WAITING. It became ready when it was first seen. Held, over-cap and failed
 * payouts wait on finance, not the drain, so they are left out.
 */
export async function incomeWaitingToPost(orgId: string): Promise<WaitingToPost[]> {
  const on = await postingOnAt(orgId);
  const rows = await db.payoutReconciliation.findMany({ where: { orgId, status: PayoutReconciliationStatus.WAITING }, select: { id: true, source: true, createdAt: true } });
  return rows.flatMap((r) => {
    const onAt = stampOf(on, r.source);
    return onAt && r.createdAt > onAt ? [{ id: String(r.id), readyAt: r.createdAt }] : [];
  });
}

/**
 * The income cron step: match every paid payout, stamp switch-on, read the books closing date,
 * check every assigned bucket (alerting finance once per bucket that has become unusable), then
 * post the outbox's WAITING rows and every NEEDS_MAPPING row, oldest first. A payout first seen
 * after switch-on books itself, however late it arrived; one seen before goes to finance as
 * NO_DEPOSIT on its first turn, unless it matches. A payout with an undecided item, unusable bucket or sale
 * missing lines holds as NEEDS_MAPPING until the gap closes. Creates stop at the org's count and cents caps, which
 * fire the finance alert; failures and amount matches do not count. A payout whose post throws is
 * reported and the run goes on. The host calls it in a try/catch; it returns counts only.
 */
export async function drainIncomeOutbox(orgId: string, now: Date = new Date(), turn?: PostingTurn): Promise<DrainResult> {
  const reconcile = await runReconcile(orgId, now);
  if (reconcile.status !== "ran") return { reconcile, post: reconcile.status };
  const { mirror, posting, alerts } = getIncomeConfig();
  // A cap hit must reach finance, so the drain never creates without the alert bound.
  if (!posting || !alerts) return { reconcile, post: "unbound" };
  // Shopify payouts post only from a newest-wins mirror; Benevity deposits need no mirror.
  const shopifyPosts = !!mirror && posting.mirrorNewestWins;
  const dueWhere = {
    orgId,
    ...(shopifyPosts ? {} : { source: DEPOSIT_SOURCE.BENEVITY }),
    OR: [{ status: PayoutReconciliationStatus.WAITING }, { status: PayoutReconciliationStatus.OPEN, kind: RECON_KIND.NEEDS_MAPPING }],
  };
  const benevityDue = (await db.payoutReconciliation.count({ where: { ...dueWhere, source: DEPOSIT_SOURCE.BENEVITY } })) > 0;
  if (!shopifyPosts && !benevityDue) return { reconcile, post: mirror ? "gated" : "unbound" };

  // After reconcile, so every payout the mirror already holds is dated before the stamp. Each
  // source switches on only when it posts, so one source's rows never start the other's clock.
  if (shopifyPosts) await switchOn(orgId, DEPOSIT_SOURCE.SHOPIFY, now);
  if (benevityDue) await switchOn(orgId, DEPOSIT_SOURCE.BENEVITY, now);
  const switchedOn = await postingOnAt(orgId);
  const onAtOf = (source: string) => {
    const at = stampOf(switchedOn, source);
    if (!at) throw new Error(`income switch-on for ${source} was not recorded`);
    return at;
  };
  let closeDate: string | null;
  try {
    closeDate = await posting.client.bookCloseDate();
  } catch (err) {
    incomeRuntime.failed("deposit-build", err, "books closing date");
    return { reconcile, post: "unreadable" };
  }

  const problem = await checkBuckets(orgId);
  const caps = await readIncomeSettings(db, orgId);
  const accounts = await roleAccounts();
  const today = await orgDay(now);
  const due = (
    await db.payoutReconciliation.findMany({
      where: dueWhere,
      orderBy: [{ payoutDate: "asc" }, { id: "asc" }],
    })
  ).filter((r) => isHeld(r) || r.createdAt > onAtOf(r.source) || today <= addDays(r.payoutDate, windowDays(r.source, caps.benevityMatchWindowDays)));

  const post: PostCounts = { posted: 0, matched: 0, queued: 0, failed: 0, throttled: 0, waiting: 0, over_cap: 0, held: 0, capped: null };
  // The count cap is the org's across sources; each source has its own cents cap.
  const createdCents: Record<string, number> = {};
  const centsCap = (source: string) => (source === DEPOSIT_SOURCE.BENEVITY ? caps.benevityMaxCreateCentsPerRun : caps.maxCreateCentsPerRun);
  const alert = (cap: "count" | "cents", remaining: number, source: string) =>
    alerts.postCapReached({ orgId, cap, created: post.posted, createdCents: createdCents[source] ?? 0, remaining });

  // Null ends the run: another holder has the lock (busy), or a cap stopped it.
  let busy = false;
  const postDue = async (r: PayoutReconciliation): Promise<PostOutcome | null> => {
    const cents = Math.abs(r.payoutNetCents);
    const cap = centsCap(r.source);
    const sofar = createdCents[r.source] ?? 0;
    const onAt = onAtOf(r.source);
    const mayCreate = r.createdAt > onAt;
    // The mapping check comes before the caps so a held row keeps its reason.
    const expected = isBenevity(r) ? expectedOf(r) : null;
    const sales = expected || !mirror ? undefined : await payoutSales(orgId, r.payoutGid, mirror, accounts);
    const gap = expected ? expectedGap(expected, problem) : sales ? mappingGap(sales, problem) : null;
    if (gap) {
      const held = await holdForMapping(orgId, r.id, gap, false);
      busy = !held;
      return held && heldOutcome(held).outcome;
    }
    // A row whose roles finance has not mapped is skipped before the caps, so it never counts or parks.
    if (missingRoles(r, accounts).length) return "waiting";
    // Only a row the app may create is held to the caps.
    if (mayCreate) {
      if (cents > cap) {
        if (!(await parkOverCap(orgId, r.id, r.payoutNetCents, cap))) {
          busy = true;
          return null;
        }
        await alert("cents", 1, r.source);
        return "over_cap";
      }
      if (post.posted >= caps.maxCreatesPerRun || sofar + cents > cap) {
        // ponytail: the cents cap stops the whole run, as with one source; skip just that source if Benevity volume grows.
        post.capped = post.posted >= caps.maxCreatesPerRun ? "count" : "cents";
        await alert(post.capped, due.length - due.indexOf(r), r.source);
        return null;
      }
    }
    const result = await postPayout(orgId, r.id, { closedThrough: await closedThroughOf(closeDate, onAt), mayCreate }, false, {
      problem, sales, accounts, benevityWindowDays: caps.benevityMatchWindowDays, drain: true,
    });
    busy = !result;
    if (result?.outcome === "posted") createdCents[r.source] = sofar + cents;
    return result?.outcome ?? null;
  };

  const stop = await runDrain<PayoutReconciliation, PostOutcome>(due, {
    counts: post,
    throttled: "throttled",
    turn,
    // The org's own count cap stops the run in postDue, with its alert; this is only the shared ceiling.
    maxCreatesPerRun: MAX_CREATES_PER_RUN_CEILING,
    post: async (r) => {
      try {
        return await postDue(r);
      } catch (err) {
        // A claim the post took waits out STALE_CLAIM_MS; the post that takes it over looks for its deposit by key first.
        incomeRuntime.failed("deposit-post", err, `payout reconciliation ${r.id}`);
        return "failed";
      }
    },
  });
  if (busy) return { reconcile, post: "busy" };
  if (stop?.by === "throttled") console.warn("[income] qb_drain_throttled", { remaining: stop.remaining });
  if (stop?.by === "count") {
    post.capped = "count";
    await alert("count", stop.remaining, due[due.length - stop.remaining].source);
  }
  return { reconcile, post };
}

/** Whether finance excluded an app entry from matching, or answered its warning on this payout. */
async function financeAnswered(tx: TxClient, orgId: string, id: number, entryId: string): Promise<boolean> {
  if (await tx.incomeQbMatchExclusion.findUnique({ where: { orgId_qbTxnId: { orgId, qbTxnId: entryId } }, select: { id: true } })) return true;
  const answer = await tx.incomeAuditLog.findFirst({
    where: {
      orgId,
      entityType: "payout_reconciliation",
      entityId: String(id),
      actorUserId: { not: null },
      after: { contains: JSON.stringify(answeredEntryRef(entryId)) },
    },
    select: { id: true },
  });
  return answer !== null;
}

/** What one orphan sweep read and reported. */
export type SweepResult = { status: "unbound" } | { status: "ran"; read: number; flagged: number; full: boolean };

/**
 * The daily orphan sweep: one read of every deposit QuickBooks created since the oldest
 * attempt in the last SWEEP_DAYS, and a queue note on each payout whose key an entry carries
 * but which does not hold that entry. A capped read alerts finance that some entries went
 * unseen. Reads QuickBooks only; finance voids or links what it reports, or on a skipped payout,
 * which takes no link, voids it or clears the note. Unconfigured or unbound, it reads nothing.
 */
export async function runIncomeOrphanSweep(orgId: string, now: Date = new Date()): Promise<SweepResult> {
  const { posting, alerts } = incomeRuntime.configured() ?? {};
  if (!posting || !alerts) return { status: "unbound" };
  const oldest = await db.payoutReconciliation.findFirst({
    where: { orgId, qbCreateAttemptedAt: { gte: new Date(now.getTime() - SWEEP_DAYS * 86_400_000) } },
    orderBy: { qbCreateAttemptedAt: "asc" },
    select: { qbCreateAttemptedAt: true },
  });
  if (!oldest?.qbCreateAttemptedAt) return { status: "ran", read: 0, flagged: 0, full: false };
  const { entries, full } = await posting.client.createdSince("Deposit", oldest.qbCreateAttemptedAt);
  if (full) await alerts.sweepIncomplete({ orgId, since: oldest.qbCreateAttemptedAt });

  const rows = await db.payoutReconciliation.findMany({ where: { orgId }, select: { id: true, orgId: true, source: true, payoutGid: true } });
  const byKey = new Map<string, number>(rows.map((r) => [rowKey(r), r.id] as const));
  let flagged = 0;
  const stray = (e: { Id: string }) => `app entry ${e.Id} is not linked`;
  const noteOn = (row: { resolution: string | null }, e: { Id: string }) =>
    row.resolution === RECON_RESOLUTION.DISMISSED
      ? `${stray(e)} and was found after this payout was skipped; void it in QuickBooks, or clear this note to leave it there`
      : `${stray(e)}; void or link it`;
  for (const e of entries) {
    // A voided entry keeps its memo at a zero total.
    if (e.TotalAmt === 0) continue;
    for (const key of appKeysOf(e)) {
      const id = byKey.get(key);
      if (id === undefined) continue;
      // Under the lock finance's match, dismiss and clear take, so a decision made meanwhile wins.
      const noted = await db.$transaction(async (tx) => {
        await lockReconciliation(tx, orgId, true);
        const row = await tx.payoutReconciliation.findUniqueOrThrow({ where: { id } });
        if (row.depositId === e.Id || isClaimed(row, now.getTime()) || row.qbNote?.includes(stray(e))) return false;
        if (await financeAnswered(tx, orgId, id, e.Id)) return false;
        const note = noteOn(row, e);
        const saved = await tx.payoutReconciliation.update({ where: { id }, data: { qbNote: nextNote(row.qbNote, null, note) } });
        await audit(tx, orgId, "reconciliation.orphan_entry", row, saved, { userId: null, reason: note });
        return true;
      });
      if (noted) flagged++;
    }
  }
  return { status: "ran", read: entries.length, flagged, full };
}
