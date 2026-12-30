// The in-kind drain: each accepted gift books as one QuickBooks JournalEntry,
// unless finance already booked it by hand as a Deposit into and a Purchase out of the in-kind
// clearing account, which the drain matches instead. Claim, call, settle, as the other lanes.
import { KindedError, kindOf, type FailureKind } from "@checkin/component-kit";
import { dollarsToCents } from "@checkin/money";
import {
  STALE_CLAIM_MS,
  SWEEP_DAYS,
  appKeyOf,
  appKeysOf,
  ownEntryOf,
  findOrCreateInKindJournal,
  isThrottled,
  postFailure,
  roleAccountIds,
  qbGate,
  qbKey,
  readCloseDate,
  retryNextRun,
  runDrain,
  shiftDate,
  type BooksMapRole,
  type CloseRead,
  type FaultText,
  type FindOrCreateResult,
  type InKindJournalLine,
  type PostingTurn,
  type SwitchOn,
  type QboAccount,
  type QboDeposit,
  type WaitingToPost,
  type QboJournalEntry,
  type QboPurchase,
  type QuickBooksClient,
} from "@checkin/quickbooks";
import { db, isUniqueConstraintError, type DbOrTx } from "../db";
import { bulkDonationRuntime, getInKindAccounts, getInKindQbPosting, orgDay } from "../runtime";
import type { InKindQbPosting } from "../contract";
import { recordEvent } from "../repositories/audit";
import { readDonationSettings, type DonationSettings } from "../services/settingsService";
import type { AuditContext } from "../workflows/disbursement.actor";
import { inKindReadiness, type GiftToBook, type ReadinessContext } from "../services/inKindAcceptService";
import { registerCapitalLines, type RegisterCounts } from "../services/inKindCapitalService";
import { checkInKindQbDrift, type InKindDriftCounts } from "./in-kind-drift";
import { QB_MATCH_STATE } from "./qb-match";
import { lineAccounts } from "./in-kind-accounts";

/** Every books-map role the lane needs before it runs; clearing is only for matching finance's hand bookings. Each line's debit account comes from its part. */
export const IN_KIND_ROLES = ["INKIND_INCOME", "INKIND_CLEARING"] as const satisfies readonly BooksMapRole[];
/** The accounts other lanes match and book through; the clearing account may be none of them. */
const LANE_ACCOUNT_ROLES: readonly BooksMapRole[] = ["SHOPIFY_BANK", "BENEVITY_BANK", "EXPENSE_PAYMENT"];
const KEY_LANE = "in-kind";
const SYSTEM = { actorUserId: null, actorUsername: "system:qb-drain", correlationId: null };

type Accounts = Partial<Record<BooksMapRole, string>>;

/** Fails closed: every in-kind role set, and the clearing account no other lane's account in the books map. */
export function inKindAccountsReady(accounts: Accounts): boolean {
  const clearing = accounts.INKIND_CLEARING;
  return IN_KIND_ROLES.every((r) => !!accounts[r]) && LANE_ACCOUNT_ROLES.every((r) => accounts[r] !== clearing);
}

/** The gift's idempotency key: gift ids are unique per source table, so source and id alone identify it. */
export function inKindKey(source: string, giftId: number): string {
  return qbKey(KEY_LANE, `${source}:${giftId}`);
}

export async function inKindPostingOnAt(orgId: string): Promise<Date | null> {
  return (await db.donationOrgSettings.findUnique({ where: { orgId } }))?.inKindQbPostingOnAt ?? null;
}

/** Switches the lane on: the stamp is written only while unset, so it never moves. */
async function switchInKindPostingOn(orgId: string, now: Date): Promise<Date> {
  await db.donationOrgSettings.createMany({ data: [{ orgId }], skipDuplicates: true });
  const { count } = await db.donationOrgSettings.updateMany({ where: { orgId, inKindQbPostingOnAt: null }, data: { inKindQbPostingOnAt: now } });
  if (count > 0) {
    await recordEvent(db, { orgId, entityType: "donation_org_settings", entityId: orgId, eventType: "IN_KIND_QB_SWITCHED_ON", ...SYSTEM, payload: { at: now.toISOString() } });
  }
  const at = await inKindPostingOnAt(orgId);
  if (!at) throw new Error("the in-kind posting stamp did not save");
  return at;
}

const windowOf = (date: string, days: number) => ({ from: shiftDate(date, -days), to: shiftDate(date, days) });

/** One QuickBooks entry a settle claims for the gift. */
export interface Entry {
  side: "journal" | "revenue" | "expense";
  entity: "JournalEntry" | "Deposit" | "Purchase";
  id: string;
  /** The entry's date as booked, the baseline the drift check compares. */
  txnDate: string;
}

/** What a post settles to. */
export interface Settlement {
  state: string;
  note: string | null;
  entries: Entry[];
  booked?: { totalCents: number; txnDate: string };
  /** This post's own call created the entry; a key match or lookup settles CREATED without it. */
  createdNow?: boolean;
  /** The post failed: the gift is stuck with the note as its error. The kind goes to the on-failure port. */
  failure?: FailureKind;
  /** QuickBooks' fault codes on a refused create. */
  codes?: readonly string[];
  /** The refusal's own words, for the posting's finance-only column. */
  faultText?: FaultText;
  /** Held for finance without calling QuickBooks, so it says nothing about whether QuickBooks is up. */
  noCall?: boolean;
  /** QuickBooks throttled the post: settle only releases the claim, back to the state before it. */
  throttled?: true;
  /** A transient failure with a retry left: settle released the claim, back to the state before it, for the next run. */
  retrying?: true;
}

/** Everything one run reads once. */
export interface Run {
  orgId: string;
  /** Finance's "book it": the gift may be created before switch-on, and from any state finance resolves. */
  book: boolean;
  /** A retry from the Problems list: only a stuck gift is taken. */
  retry?: boolean;
  client: QuickBooksClient;
  accounts: Accounts;
  classes: ReadonlyMap<number, string>;
  close: CloseRead;
  /** Null only for finance's "book it" before the lane is switched on. */
  on: SwitchOn | null;
  /** Who the settle is audited as: the drain, or the finance holder who asked to book. */
  actor: AuditContext;
  ctx: ReadinessContext;
  /** Every gift still to book, so a hand booking two gifts could own goes to finance. */
  open: GiftToBook[];
  settings: DonationSettings;
  /** QuickBooks' chart of accounts, read at most once per run. */
  qbAccounts: () => Promise<QboAccount[]>;
}

/** The run's one read of QuickBooks' chart of accounts, on first use. */
export function chartOfAccounts(client: QuickBooksClient): () => Promise<QboAccount[]> {
  let read: Promise<QboAccount[]> | undefined;
  return () => (read ??= client.accounts());
}

/**
 * `failed`: the post failed and the gift is stuck until a person retries it; `held` went to finance without a QuickBooks call;
 * `throttled`: QuickBooks throttled the post and the gift is as it was before the claim.
 */
export type InKindPostOutcome = "posted" | "matched" | "unbooked" | "needs_finance" | "held" | "failed" | "throttled" | "waiting";

/** The states the drain posts again on its own: a post a run could not finish, and a gift whose lines now may have their accounts. */
const POSTABLE: readonly string[] = [QB_MATCH_STATE.POST_FAILED, QB_MATCH_STATE.NEEDS_ACCOUNT];
/** The states finance resolves: book it, skip it, or match it by id. */
export const IN_KIND_HELD_STATES: readonly string[] = [QB_MATCH_STATE.UNBOOKED, QB_MATCH_STATE.NEEDS_FINANCE, QB_MATCH_STATE.NEEDS_ACCOUNT, QB_MATCH_STATE.POST_FAILED];

export async function lockPosting(tx: DbOrTx, orgId: string, source: string, giftId: number) {
  await tx.$queryRaw`SELECT id FROM in_kind_postings WHERE org_id = ${orgId} AND source = ${source} AND gift_id = ${giftId} FOR UPDATE`;
  return tx.inKindPosting.findUnique({ where: { orgId_source_giftId: { orgId, source, giftId } } });
}

type Claimable = { matchState: string; qbFirstFailedAt: Date | null };

/** Finance's "book it" takes any gift held for finance, a retry only a stuck one, and the drain one that is not stuck. */
function mayClaim(run: Run, posting: Claimable | null): boolean {
  if (!posting) return !run.retry;
  if (run.book) return IN_KIND_HELD_STATES.includes(posting.matchState);
  if (run.retry) return posting.qbFirstFailedAt !== null && IN_KIND_HELD_STATES.includes(posting.matchState);
  return drainMayClaim(posting);
}

function drainMayClaim(posting: Claimable): boolean {
  return posting.qbFirstFailedAt === null && POSTABLE.includes(posting.matchState);
}

/**
 * Locks the gift, checks it still waits on nothing but booking, and claims it. The first create
 * attempt is stamped only when the gate lets this post create. Returns the gift with the attempt
 * stamp as it stood before this claim, or why there is nothing to post.
 */
async function claim(run: Run, source: GiftToBook["source"], id: number, now: Date) {
  return db.$transaction(async (tx) => {
    const gift = await inKindReadiness.lockReadyGift(tx, run.orgId, source, id, run.ctx);
    if (!gift || !gift.txnDate) return "not_ready" as const;
    const posting = await lockPosting(tx, run.orgId, source, id);
    const stale = posting?.matchState === QB_MATCH_STATE.POSTING && (posting.claimedAt?.getTime() ?? 0) < now.getTime() - STALE_CLAIM_MS;
    if (!stale && !mayClaim(run, posting)) return "busy" as const;
    const gate = qbGate(gift.txnDate, run.close, run.on, gift.createdAt, run.book);
    const attempt = gate.mayCreate && gift.txnDate > gate.closedThrough ? now : null;
    const data = { matchState: QB_MATCH_STATE.POSTING, claimedAt: now, qbCreateAttemptedAt: posting?.qbCreateAttemptedAt ?? attempt };
    await tx.inKindPosting.upsert({ where: { orgId_source_giftId: { orgId: run.orgId, source, giftId: id } }, create: { orgId: run.orgId, source, giftId: id, ...data }, update: data });
    // A gift with no posting row, or a stale claim, goes back as a post a run could not finish.
    const prior = !posting || stale ? QB_MATCH_STATE.POST_FAILED : posting.matchState;
    return { gift, txnDate: gift.txnDate, gate, attemptedBefore: posting?.qbCreateAttemptedAt ?? null, prior };
  });
}

/** Entries other gifts already hold, per entity. */
async function heldIds(orgId: string, entity: Entry["entity"]): Promise<Set<string>> {
  const rows = await db.inKindBooking.findMany({ where: { orgId, qbEntity: entity, qbTxnId: { not: null } }, select: { qbTxnId: true } });
  return new Set(rows.flatMap((r) => (r.qbTxnId ? [r.qbTxnId] : [])));
}

/**
 * The app's own JournalEntry for an attempted gift, found by key among those created since the
 * attempt. A voided entry keeps its memo at a zero total, and a gift with no value is never
 * booked, so a $0 entry is never a gift's own.
 */
export async function lookupOwnJournal(run: Pick<Run, "orgId" | "client">, gift: Pick<GiftToBook, "source" | "id">, since: Date): Promise<Settlement | null> {
  let read: { entries: QboJournalEntry[]; full: boolean };
  try {
    read = await run.client.createdSince("JournalEntry", since);
  } catch (err) {
    if (isThrottled(err)) return THROTTLED;
    return { ...needsFinance(`The app may already have booked this gift: the QuickBooks read failed (${message(err).slice(0, 200)})`), failure: readKind(kindOf(err)) };
  }
  const found = ownEntryOf(read, inKindKey(gift.source, gift.id), false);
  if (found.kind === "none") return null;
  if (found.kind === "unsure") {
    const why =
      found.reason === "fullPage" ? "the read of JournalEntries created since its first attempt filled a page"
      : found.reason === "manyKeys" ? `JournalEntry ${found.entry.Id} carries more than one app key`
      : `JournalEntries ${found.entries.map((j) => j.Id).join(", ")} carry its key`;
    return needsFinance(`The app may already have booked this gift: ${why}`);
  }
  const own = found.entry;
  if ((await heldIds(run.orgId, "JournalEntry")).has(own.Id)) return needsFinance(`The app's QuickBooks JournalEntry ${own.Id} is held by another gift`);
  return { state: QB_MATCH_STATE.CREATED, note: null, entries: [{ side: "journal", entity: "JournalEntry", id: own.Id, txnDate: own.TxnDate }], booked: { totalCents: dollarsToCents(own.TotalAmt), txnDate: own.TxnDate } };
}

const giftDetail = (source: GiftToBook["source"], id: number) => `${source} gift ${id}`;
const needsFinance = (note: string): Settlement => ({ state: QB_MATCH_STATE.NEEDS_FINANCE, note, entries: [] });
const heldNoCall = (note: string): Settlement => ({ ...needsFinance(note), noCall: true });
const THROTTLED: Settlement = { state: QB_MATCH_STATE.POST_FAILED, note: null, entries: [], throttled: true };
/** Only a refused create is about the gift; a read every gift shares, refused, is the app's fault. */
const readKind = (failure: FailureKind): FailureKind => (failure === "data" ? "bug" : failure);
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * Deposits held by another gift. No other lane can hold one in the clearing account: income
 * holds only deposits in its bank roles, which inKindAccountsReady keeps apart from clearing.
 */
export function claimedDepositIds(orgId: string): Promise<Set<string>> {
  return heldIds(orgId, "Deposit");
}

/**
 * Finance's hand booking: a Deposit into the clearing account and a Purchase out of it, each for
 * the gift's total, inside its window, held by no other gift or lane and carrying no app key. Both
 * found once, and no other open gift could own them, is a match; anything else is finance's to decide.
 */
async function matchClearingPair(run: Run, gift: GiftToBook, txnDate: string): Promise<Settlement | null> {
  const clearing = run.accounts.INKIND_CLEARING;
  const w = windowOf(txnDate, run.settings.qbMatchWindowDays);
  const [deposits, purchases, heldDeposits, heldPurchases] = await Promise.all([
    run.client.depositsBetween(w.from, w.to),
    run.client.purchasesBetween(w.from, w.to),
    claimedDepositIds(run.orgId),
    heldIds(run.orgId, "Purchase"),
  ]);
  const fits = (e: QboDeposit | QboPurchase, account: string | undefined, held: Set<string>) =>
    account === clearing && dollarsToCents(e.TotalAmt) === gift.totalCents && appKeyOf(e) === undefined && !held.has(e.Id);
  const d = deposits.filter((e) => fits(e, e.DepositToAccountRef?.value, heldDeposits));
  const p = purchases.filter((e) => fits(e, e.AccountRef?.value, heldPurchases));
  if (d.length === 0 && p.length === 0) return null;
  const ids = [...d.map((e) => `Deposit ${e.Id}`), ...p.map((e) => `Purchase ${e.Id}`)].join(", ");
  if (d.length !== 1 || p.length !== 1) return needsFinance(`Finance's clearing-account bookings ${ids} may be this gift's; match them or skip`);
  const rivals = run.open.filter((o) => (o.source !== gift.source || o.id !== gift.id) && o.totalCents === gift.totalCents && o.txnDate && [d[0].TxnDate, p[0].TxnDate].every((t) => inWindow(t, o.txnDate as string, run.settings.qbMatchWindowDays)));
  if (rivals.length > 0) return needsFinance(`Finance's clearing-account bookings ${ids} could belong to this gift or another of the same value; match them to one`);
  return {
    state: QB_MATCH_STATE.MATCHED,
    note: null,
    entries: [
      { side: "revenue", entity: "Deposit", id: d[0].Id, txnDate: d[0].TxnDate },
      { side: "expense", entity: "Purchase", id: p[0].Id, txnDate: p[0].TxnDate },
    ],
    booked: { totalCents: gift.totalCents, txnDate: d[0].TxnDate },
  };
}

function inWindow(date: string, around: string, days: number): boolean {
  const w = windowOf(around, days);
  return date >= w.from && date <= w.to;
}

/**
 * The gift's one journal entry: its total credited to in-kind income, each line debited to finance's
 * hand-set account or its part's expense account rule, a line finance made capital through a rule marked capital.
 * Any line without a usable account holds the gift as NEEDS_ACCOUNT, which each run tries again.
 */
async function journalLines(run: Run, gift: GiftToBook): Promise<InKindJournalLine[] | Settlement> {
  const classId = run.classes.get(gift.budgetOwnerId);
  if (!classId) return heldNoCall("The gift's bucket has no QuickBooks Class in the books map");
  const income = run.accounts.INKIND_INCOME;
  if (!income) return heldNoCall("The books map has no in-kind income account");
  const { lines } = gift;
  const assets = new Set(lines.filter((l) => l.isCapital).map((l) => l.id));
  const parts = lines.flatMap((l) => (l.quickBooksAccountId || !l.gtin13 ? [] : [{ lineId: l.id, gtin13: l.gtin13, isCapital: l.isCapital }]));
  const [ruled, qb] = await Promise.all([getInKindAccounts().resolve(run.orgId, parts), run.qbAccounts()]);
  const accounts = lineAccounts(lines, assets, new Map(ruled.map(({ lineId, ...r }) => [lineId, r])), qb, roleAccountIds(run.accounts));
  if (typeof accounts === "string") return { state: QB_MATCH_STATE.NEEDS_ACCOUNT, note: accounts, entries: [] };
  const debits = lines.flatMap((l): InKindJournalLine[] => {
    const accountId = accounts.get(l.id);
    return accountId ? [{ postingType: "Debit", accountId, amountCents: l.valueCents, classId, description: l.description.slice(0, 4000) }] : [];
  });
  return [{ postingType: "Credit", accountId: income, amountCents: gift.totalCents, classId, description: "In-kind contribution" }, ...debits];
}

/** A failed post: the gift is stuck for finance with the error; a refusal says QuickBooks refused it. */
function failedPost(failure: FailureKind, error: string, codes?: readonly string[], faultText?: FaultText): Settlement {
  return { ...needsFinance((failure === "data" ? `QuickBooks refused this gift: ${error}` : error).slice(0, 500)), failure, codes, ...(faultText && { faultText }) };
}

function fromJournal(r: FindOrCreateResult, gift: GiftToBook, txnDate: string): Settlement {
  switch (r.kind) {
    case "found":
    case "created": {
      const booked = r.kind === "found" ? r.txnDate : txnDate;
      return { state: QB_MATCH_STATE.CREATED, note: null, entries: [{ side: "journal", entity: "JournalEntry", id: r.id, txnDate: booked }], booked: { totalCents: gift.totalCents, txnDate: booked }, createdNow: r.kind === "created" };
    }
    case "ambiguous":
      return needsFinance(`The app may already have booked this gift: JournalEntries ${r.ids.join(", ")} carry its key`);
    case "closed":
      return { state: QB_MATCH_STATE.UNBOOKED, note: "Dated in closed books: the app will not book it; finance skips it", entries: [] };
    case "needs-finance":
      return { state: QB_MATCH_STATE.UNBOOKED, note: null, entries: [] };
    case "failed":
      if (r.throttled) return THROTTLED;
      return failedPost(r.onCreate ? r.failure : readKind(r.failure), r.error, r.codes, r.faultText);
  }
}

/** The QuickBooks half of a post, outside any transaction: look first by key, then finance's hand booking, then the gate. */
async function call(run: Run, gift: GiftToBook, txnDate: string, gate: { closedThrough: string; mayCreate: boolean }, attemptedBefore: Date | null): Promise<Settlement> {
  try {
    if (gift.totalCents <= 0) return heldNoCall("This gift has no value to book; skip it");
    // Accepting refuses a line that would book at $0, so one here is a bug.
    const unvalued = gift.lines.find((l) => l.valueCents <= 0);
    if (unvalued) throw new Error(`Line ${unvalued.id} of in-kind gift ${gift.source} ${gift.id} has no value to book`);
    if (attemptedBefore) {
      const own = await lookupOwnJournal(run, gift, attemptedBefore);
      if (own) return own;
    }
    const pair = await matchClearingPair(run, gift, txnDate);
    if (pair) return pair;
    const lines = await journalLines(run, gift);
    if (!Array.isArray(lines)) return lines;
    const result = await findOrCreateInKindJournal(run.client, {
      txnDate,
      lines,
      memo: `In-kind gift ${gift.source} ${gift.id}`,
      key: inKindKey(gift.source, gift.id),
      window: windowOf(txnDate, run.settings.qbMatchWindowDays),
      claimedIds: await heldIds(run.orgId, "JournalEntry"),
      closedThrough: gate.closedThrough,
      mayCreate: gate.mayCreate,
      accounts: run.accounts,
    });
    // The run could not read the closing date, so nothing was tried for the gift.
    if (result.kind === "needs-finance" && !run.close.ok) {
      return { state: QB_MATCH_STATE.POST_FAILED, note: "The books closing date could not be read; the next run tries again", entries: [] };
    }
    return fromJournal(result, gift, txnDate);
  } catch (err) {
    if (isThrottled(err)) return THROTTLED;
    return failedPost(readKind(kindOf(err)), message(err), undefined, postFailure(err).faultText);
  }
}

/**
 * Saves the outcome only while the claim is still this post's, and returns what it saved; a lost claim after a create the gift does not hold leaves finance a note.
 * A throttled post puts the gift back in `prior`, its state before the claim, with nothing else changed;
 * so does a drain's timeout, network error or 5xx with a retry left, counting it, and the next run posts the gift again.
 */
async function settle(run: Run, gift: GiftToBook, claimedAt: Date, s: Settlement, prior: string): Promise<Settlement | null> {
  return db.$transaction(async (tx) => {
    const posting = await lockPosting(tx, run.orgId, gift.source, gift.id);
    if (posting?.matchState !== QB_MATCH_STATE.POSTING || posting.claimedAt?.getTime() !== claimedAt.getTime()) {
      const created = s.createdNow ? s.entries.find((e) => e.entity === "JournalEntry") : undefined;
      if (created && posting) {
        const held = await tx.inKindBooking.findFirst({ where: { orgId: run.orgId, source: gift.source, giftId: gift.id, qbEntity: created.entity, qbTxnId: created.id } });
        if (!held) await tx.inKindPosting.update({ where: { id: posting.id }, data: { qbNote: withNoteLine(posting.qbNote, `QuickBooks JournalEntry ${created.id} was created by a post that lost its claim; void it or link it`) } });
      }
      return null;
    }
    if (s.throttled) {
      await tx.inKindPosting.update({ where: { id: posting.id }, data: { matchState: prior, claimedAt: null } });
      return s;
    }
    if (s.failure && !run.book && !run.retry && retryNextRun(s.failure, posting.qbTransientFailures)) {
      console.warn(`[bulk-donation] in-kind post for ${giftDetail(gift.source, gift.id)} failed transiently; the next run retries it`);
      await tx.inKindPosting.update({ where: { id: posting.id }, data: { matchState: prior, claimedAt: null, qbTransientFailures: posting.qbTransientFailures + 1 } });
      return { state: prior, note: null, entries: [], retrying: true };
    }
    await writeSettlement(tx, run.orgId, gift, posting, s, run.actor, { from: QB_MATCH_STATE.POSTING });
    return s;
  });
}

/**
 * Claims the settlement's entries for the gift (the unique index refuses one another gift holds),
 * saves its state and audits it. A failure keeps the first failure's time and the latest error; a
 * post the run could not finish leaves them; any other settlement clears them. The settlement's
 * note replaces the old one; the sweep notes again any stray entry still unlinked and unanswered.
 */
export async function writeSettlement(
  tx: DbOrTx,
  orgId: string,
  gift: Pick<GiftToBook, "source" | "id" | "entityType" | "entityId">,
  posting: { id: number; qbFirstFailedAt: Date | null },
  s: Settlement,
  actor: AuditContext,
  payload: Record<string, unknown>,
): Promise<void> {
  for (const e of s.entries) {
    await tx.inKindBooking.create({ data: { orgId, source: gift.source, giftId: gift.id, side: e.side, matchState: s.state, qbEntity: e.entity, qbTxnId: e.id, bookedTxnDate: e.txnDate } });
  }
  const stuck = s.failure
    ? { qbFirstFailedAt: posting.qbFirstFailedAt ?? new Date(), qbLastError: s.note, qbFaultText: s.faultText?.reveal() ?? null }
    : s.state === QB_MATCH_STATE.POST_FAILED ? {} : { qbFirstFailedAt: null, qbLastError: null, qbFaultText: null, qbTransientFailures: 0 };
  await tx.inKindPosting.update({
    where: { id: posting.id },
    data: { matchState: s.state, claimedAt: null, qbNote: s.note, bookedTotalCents: s.booked?.totalCents ?? null, bookedTxnDate: s.booked?.txnDate ?? null, ...stuck },
  });
  await recordEvent(tx, {
    orgId,
    entityType: gift.entityType,
    entityId: gift.entityId,
    eventType: IN_KIND_SETTLED,
    ...actor,
    payload: { ...payload, to: s.state, entries: s.entries, note: s.note, ...(s.failure ? { failure: s.failure } : {}) },
  });
}

/**
 * One gift: claim, call, settle. Another gift holding an entry this post found sends it to finance,
 * never to a second claim. `not_ready` and `busy` (another post holds it) are the drain's "waiting".
 */
export async function postGift(run: Run, source: GiftToBook["source"], id: number, now = new Date()): Promise<InKindPostOutcome | "not_ready" | "busy"> {
  const claimed = await claim(run, source, id, now);
  if (typeof claimed === "string") return claimed;
  let saved: Settlement | null;
  try {
    saved = await callAndSettle(run, claimed, now);
  } catch (err) {
    // The failing transaction rolled back, so the failure is recorded in a fresh one. The attempt stamp stays, so a retry looks for the entry by key first.
    console.warn(`[bulk-donation] in-kind post threw for ${giftDetail(source, id)}`, err);
    const f = postFailure(err);
    saved = await settle(run, claimed.gift, now, f.throttled ? THROTTLED : failedPost(f.failure, f.error, f.codes, f.faultText), claimed.prior);
  }
  if (!saved) return "waiting";
  if (saved.failure) {
    bulkDonationRuntime.failed("in-kind-posting", Object.assign(new KindedError(saved.failure, saved.note ?? ""), { codes: saved.codes ?? [] }), giftDetail(source, id));
  }
  return outcomeOf(saved);
}

type Claimed = Exclude<Awaited<ReturnType<typeof claim>>, string>;

async function callAndSettle(run: Run, claimed: Claimed, now: Date): Promise<Settlement | null> {
  const s = await call(run, claimed.gift, claimed.txnDate, claimed.gate, claimed.attemptedBefore);
  try {
    return await settle(run, claimed.gift, now, s, claimed.prior);
  } catch (err) {
    if (!isUniqueConstraintError(err)) throw err;
    const ids = s.entries.map((e) => `${e.entity} ${e.id}`).join(", ");
    const voidIt = s.state === QB_MATCH_STATE.CREATED ? "; the app's entry needs voiding" : "";
    return settle(run, claimed.gift, now, needsFinance(`QuickBooks ${ids} is already held by another gift${voidIt}`), claimed.prior);
  }
}

function outcomeOf(saved: Settlement): InKindPostOutcome {
  if (saved.throttled) return "throttled";
  if (saved.retrying) return "waiting";
  if (saved.noCall) return "held";
  if (saved.failure) return "failed";
  switch (saved.state) {
    case QB_MATCH_STATE.CREATED:
      return "posted";
    case QB_MATCH_STATE.MATCHED:
      return "matched";
    case QB_MATCH_STATE.UNBOOKED:
      return "unbooked";
    case QB_MATCH_STATE.POST_FAILED:
      return "waiting";
    default:
      return "needs_finance";
  }
}

/** The audit event of finance clearing a gift's note; its `answeredEntries` name the stray entries it answered. */
export const IN_KIND_NOTE_CLEARED = "IN_KIND_QB_NOTE_CLEARED";
/** The audit event of a settlement; finance's skip names the stray entries it answered in `answeredEntries`. */
export const IN_KIND_SETTLED = "IN_KIND_QB_SETTLED";
/** How a cleared note's audit names a stray app entry it answered. */
export const answeredEntryRef = (entryId: string) => `JournalEntry:${entryId}`;

/** Every stray app JournalEntry a note names: one the sweep found unlinked, or one a post created after losing its claim. */
export function strayEntriesOf(note: string | null): string[] {
  return [...(note ?? "").matchAll(/QuickBooks JournalEntry (\S+) (?:carries this gift's key|was created by a post that lost its claim)/g)].map((m) => m[1]);
}

/** A note holds one line per thing finance must answer, so a stray entry's line and another note show side by side. */
const noteLines = (note: string | null) => (note ?? "").split("\n").filter(Boolean);

/** The note with `line` added, unless it already has it. */
export function withNoteLine(note: string | null, line: string): string {
  const lines = noteLines(note);
  return lines.includes(line) ? lines.join("\n") : [...lines, line].join("\n");
}

/** The note's stray-entry lines, which a new note keeps until finance answers them. */
export function strayLinesOf(note: string | null): string[] {
  return noteLines(note).filter((line) => strayEntriesOf(line).length > 0);
}

/** Whether finance already answered this stray entry by clearing or skipping a gift whose note named it. */
async function answeredStray(orgId: string, entryId: string): Promise<boolean> {
  const answer = await db.workflowEvent.findFirst({
    where: { orgId, eventType: { in: [IN_KIND_NOTE_CLEARED, IN_KIND_SETTLED] }, actorUserId: { not: null }, payload: { contains: JSON.stringify(answeredEntryRef(entryId)) } },
    select: { id: true },
  });
  return answer !== null;
}

export type InKindSweepCounts = { entries: number; flagged: number; full: boolean } | { failed: true };

/**
 * The daily orphan sweep: every JournalEntry created since the oldest attempt in the last
 * SWEEP_DAYS days. An entry carrying a gift's key that the gift does not hold gets a
 * note for finance to void or link it, unless finance already answered it; a capped read alerts
 * finance. QuickBooks is only read.
 */
export async function sweepInKindQbStrays(
  orgId: string,
  client: QuickBooksClient,
  sweepIncomplete: InKindQbPosting["sweepIncomplete"],
  now = new Date(),
): Promise<InKindSweepCounts> {
  const oldest = await db.inKindPosting.findFirst({
    where: { orgId, qbCreateAttemptedAt: { gte: new Date(now.getTime() - SWEEP_DAYS * 86_400_000) } },
    orderBy: { qbCreateAttemptedAt: "asc" },
    select: { qbCreateAttemptedAt: true },
  });
  if (!oldest?.qbCreateAttemptedAt) return { entries: 0, flagged: 0, full: false };
  let read: { entries: QboJournalEntry[]; full: boolean };
  try {
    read = await client.createdSince("JournalEntry", oldest.qbCreateAttemptedAt);
  } catch (err) {
    console.warn("[bulk-donation] in-kind orphan sweep read failed", err);
    return { failed: true };
  }
  if (read.full) {
    try {
      await sweepIncomplete({ orgId, since: oldest.qbCreateAttemptedAt });
    } catch (err) {
      console.warn("[bulk-donation] in-kind orphan sweep read a full page, and the finance alert failed", err);
    }
  }
  const attempted = await db.inKindPosting.findMany({ where: { orgId, qbCreateAttemptedAt: { not: null } }, select: { source: true, giftId: true } });
  const byKey = new Map(attempted.map((p) => [inKindKey(p.source, p.giftId), p]));
  let flagged = 0;
  for (const entry of read.entries) {
    // A voided entry keeps its memo at a zero total.
    if (entry.TotalAmt === 0) continue;
    for (const key of appKeysOf(entry)) {
      if (!key.startsWith(`${KEY_LANE}:`)) continue;
      const gift = byKey.get(key);
      if (!gift) {
        console.warn(`[bulk-donation] QuickBooks JournalEntry ${entry.Id} carries an in-kind key no attempted gift has`);
        continue;
      }
      if (await answeredStray(orgId, entry.Id)) continue;
      const noted = await db.$transaction(async (tx) => {
        const posting = await lockPosting(tx, orgId, gift.source, gift.giftId);
        if (!posting || posting.matchState === QB_MATCH_STATE.POSTING) return false;
        const held = await tx.inKindBooking.findFirst({ where: { orgId, source: gift.source, giftId: gift.giftId, qbEntity: "JournalEntry", qbTxnId: entry.Id } });
        if (held) return false;
        const qbNote = withNoteLine(posting.qbNote, `QuickBooks JournalEntry ${entry.Id} carries this gift's key but is not linked to it; void it or link it`);
        if (posting.qbNote === qbNote) return false;
        await tx.inKindPosting.update({ where: { id: posting.id }, data: { qbNote } });
        return true;
      });
      if (noted) flagged++;
    }
  }
  return { entries: read.entries.length, flagged, full: read.full };
}

export interface InKindDrainCounts {
  posted: number;
  matched: number;
  unbooked: number;
  needs_finance: number;
  held: number;
  failed: number;
  throttled: number;
  waiting: number;
  capped: boolean;
  closeDateRead: boolean;
  sweep: InKindSweepCounts;
  drift: InKindDriftCounts;
  capital: RegisterCounts;
}

/** The books map lacks an in-kind role; `waiting` counts gifts that would otherwise post. */
export interface InKindUnconfigured {
  unconfigured: true;
  waiting: number;
}

/** Oldest gift date first, the order the books close reaches them, then the gift held longest; a gift with no date goes last. */
export function oldestFirst(gifts: readonly GiftToBook[]): GiftToBook[] {
  const day = (g: GiftToBook) => g.txnDate ?? "9999-12-31";
  return [...gifts].sort((a, b) => day(a).localeCompare(day(b)) || a.createdAt.getTime() - b.createdAt.getTime());
}

/**
 * Each dated gift the drain will still take: held after switch-on, waiting on nothing but booking,
 * and not held for finance or stuck. It became ready when the app first held it. None while the lane is off.
 */
export async function inKindWaitingToPost(orgId: string): Promise<WaitingToPost[]> {
  const onAt = await inKindPostingOnAt(orgId);
  if (!onAt) return [];
  const { ready } = await inKindReadiness.giftsToBook(orgId, await inKindReadiness.readReadiness());
  const postings = await db.inKindPosting.findMany({ where: { orgId }, select: { source: true, giftId: true, matchState: true, qbFirstFailedAt: true } });
  const postingOf = new Map(postings.map((p) => [`${p.source}:${p.giftId}`, p]));
  const drainTakes = (key: string) => {
    const p = postingOf.get(key);
    return !p || p.matchState === QB_MATCH_STATE.POSTING || drainMayClaim(p);
  };
  return ready
    .filter((g) => g.txnDate && g.createdAt > onAt)
    .map((g) => ({ id: `${g.source}:${g.id}`, readyAt: g.createdAt }))
    .filter((r) => drainTakes(r.id));
}

/**
 * The in-kind drain, run from the daily cron. It first registers each capital gift line whose period
 * is set, so the gift can book; that needs no QuickBooks. It posts only with QuickBooks bound and every in-kind
 * role in the books map, then switches the lane on (once, for good) and reads the books closing
 * date once for the run. Each gift waiting on nothing but booking posts, oldest gift date first, until the
 * per-run create limit. A gift whose post fails is stuck and the run goes on; the drain never takes
 * a stuck gift. The orphan sweep and the drift check run last.
 */
export async function runInKindQbPosting(orgId: string, now = new Date(), turn?: PostingTurn): Promise<InKindDrainCounts | "unbound" | InKindUnconfigured> {
  const capital = await registerCapitalLines(orgId);
  const posting = getInKindQbPosting();
  const client = await posting?.client();
  if (!posting || !client) return "unbound";
  const [accounts, classes] = await Promise.all([posting.booksMap.accounts(), posting.booksMap.classes()]);
  if (!inKindAccountsReady(accounts)) {
    const { ready } = await inKindReadiness.giftsToBook(orgId, await inKindReadiness.readReadiness());
    return { unconfigured: true, waiting: ready.length };
  }
  const onAt = await switchInKindPostingOn(orgId, now);
  const close = await readCloseDate(client);
  if (!close.ok) {
    console.warn("[bulk-donation] books closing date read failed; this in-kind run creates nothing", close.error);
    bulkDonationRuntime.failed("in-kind-posting", close.error, "books closing date");
  }
  const ctx = await inKindReadiness.readReadiness();
  const { ready, open } = await inKindReadiness.giftsToBook(orgId, ctx);
  const settings = await readDonationSettings(db, orgId);
  const run: Run = { orgId, book: false, actor: SYSTEM, client, accounts, classes, close, on: { at: onAt, day: await orgDay(onAt) }, ctx, open, settings, qbAccounts: chartOfAccounts(client) };

  const counts: InKindDrainCounts = {
    posted: 0, matched: 0, unbooked: 0, needs_finance: 0, held: 0, failed: 0, throttled: 0, waiting: 0,
    capped: false, closeDateRead: close.ok, sweep: { entries: 0, flagged: 0, full: false }, drift: { checked: 0, drifted: 0 }, capital,
  };
  const stop = await runDrain<GiftToBook, InKindPostOutcome>(oldestFirst(ready), {
    counts,
    maxCreatesPerRun: settings.qbMaxCreatesPerRun,
    throttled: "throttled",
    turn,
    post: async (gift) => {
      try {
        const outcome = await postGift(run, gift.source, gift.id);
        return outcome === "not_ready" || outcome === "busy" ? "waiting" : outcome;
      } catch (err) {
        // A claim, or a failure's record, that threw leaves the gift as it was; a post taking over a stale claim looks for the entry by key first.
        console.warn(`[bulk-donation] in-kind post failed for ${gift.source} gift ${gift.id}`, err);
        bulkDonationRuntime.failed("in-kind-posting", err, giftDetail(gift.source, gift.id));
        return "failed";
      }
    },
  });
  counts.capped = stop?.by === "count";
  if (stop?.by === "throttled") console.warn("[bulk-donation] qb_drain_throttled", { remaining: stop.remaining });
  // After the posts, so a gift this run linked to its own entry is not reported as a stray.
  // Each read renews the posting slot first; once another run holds it, the rest are skipped.
  if (!turn || (await turn.renew())) counts.sweep = await sweepInKindQbStrays(orgId, client, posting.sweepIncomplete, now);
  if (!turn || (await turn.renew())) counts.drift = await checkInKindQbDrift(orgId, client, now);
  return counts;
}
