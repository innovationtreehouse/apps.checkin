import { dollarsToCents } from "@checkin/money";
import { appKeysOf, qboDate, type QbKey } from "./client";
import type { QboBill, QboDeposit, QboJournalEntry, QboPurchase } from "./types";

/** A YYYY-MM-DD day moved by whole days, in UTC so it never crosses a zone. */
export function shiftDate(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** One QuickBooks entry offered for a match, reduced to what matching compares. */
export interface MatchCandidate {
  id: string;
  date: string; // YYYY-MM-DD
  amountCents: number;
  /** The account (Deposit, Purchase) or vendor (Bill) the entry is booked to. */
  ref?: string;
  /** The idempotency key the app wrote into the entry; absent on hand-booked entries. Space-joined when the entry carries several. */
  appKey?: string;
}

/** One of the lane's own unmatched records, plus the lane state matching needs. */
export interface MatchRequest {
  date: string;
  amountCents: number;
  /** When set, a hand entry must be booked to this account or vendor. */
  ref?: string;
  /** The caller's idempotency key for this record. */
  key: QbKey;
  /** Inclusive YYYY-MM-DD range every hit's date must fall in; callers pad it with a grace on both sides. */
  window: { from: string; to: string };
  /** Entries other records of the lane already hold. */
  claimedIds: ReadonlySet<string>;
  /** Entries finance excluded from matching. */
  excludedIds: ReadonlySet<string>;
}

export type MatchResult<C extends MatchCandidate = MatchCandidate> =
  | { kind: "found"; entry: C; via: "key" | "amount" }
  | { kind: "ambiguous"; ids: string[] }
  | { kind: "not-found" };

/**
 * The "find" half of match-before-create. Stateless: the caller supplies the
 * candidates (from a windowed reader) and its claimed and excluded ids.
 *
 * Every hit, key or hand, must have the exact amount, the request's ref when set, and a
 * date inside `req.window`. QuickBooks dates often sit a day or two off the record's, so
 * callers should pad the window with a grace on both sides; this function adds none.
 * A key hit that fails any check, an entry carrying the key beside another key, or a
 * matching entry carrying another record's key goes to a person: a copied or edited memo must never be taken as the app's own entry,
 * and must never fall through to a create. A voided entry keeps its memo at a zero total, so a $0
 * entry does not count as the record's own unless the record's amount is $0 too.
 */
export function findMatch<C extends MatchCandidate>(candidates: readonly C[], req: MatchRequest): MatchResult<C> {
  qboDate(req.date);
  qboDate(req.window.from);
  qboDate(req.window.to);
  if (req.window.from > req.window.to) throw new Error(`Match window is reversed: ${req.window.from} > ${req.window.to}`);

  const fits = (c: MatchCandidate) =>
    c.amountCents === req.amountCents &&
    c.date >= req.window.from &&
    c.date <= req.window.to &&
    (req.ref === undefined || c.ref === req.ref);
  const free = (c: MatchCandidate) => !req.excludedIds.has(c.id) && !req.claimedIds.has(c.id);

  const own = candidates.filter((c) => c.appKey?.split(" ").includes(req.key) && (c.amountCents !== 0 || req.amountCents === 0));
  if (own.length === 1 && own[0].appKey === req.key && fits(own[0]) && free(own[0])) return { kind: "found", entry: own[0], via: "key" };
  if (own.length > 0) return { kind: "ambiguous", ids: own.map((c) => c.id) };

  const hits = candidates.filter((c) => fits(c) && free(c));
  const hand = hits.filter((c) => c.appKey === undefined);
  if (hand.length === 1 && hits.length === 1) return { kind: "found", entry: hand[0], via: "amount" };
  if (hits.length > 0) return { kind: "ambiguous", ids: hits.map((c) => c.id) };

  return { kind: "not-found" };
}

type AppKeyOf<T> = (entry: T) => string | undefined;

export function depositCandidate(d: QboDeposit, appKeyOf?: AppKeyOf<QboDeposit>): MatchCandidate {
  return { id: d.Id, date: d.TxnDate, amountCents: dollarsToCents(d.TotalAmt), ref: d.DepositToAccountRef?.value, appKey: appKeyOf?.(d) };
}

export function purchaseCandidate(p: QboPurchase, appKeyOf?: AppKeyOf<QboPurchase>): MatchCandidate {
  return { id: p.Id, date: p.TxnDate, amountCents: dollarsToCents(p.TotalAmt), ref: p.AccountRef?.value, appKey: appKeyOf?.(p) };
}

export function billCandidate(b: QboBill, appKeyOf?: AppKeyOf<QboBill>): MatchCandidate {
  return { id: b.Id, date: b.TxnDate, amountCents: dollarsToCents(b.TotalAmt), ref: b.VendorRef?.value, appKey: appKeyOf?.(b) };
}

export function journalCandidate(j: QboJournalEntry, appKeyOf?: AppKeyOf<QboJournalEntry>): MatchCandidate {
  return { id: j.Id, date: j.TxnDate, amountCents: dollarsToCents(j.TotalAmt), appKey: appKeyOf?.(j) };
}

/** What a read of entries created since a record's first attempt says about the record's own entry. */
export type OwnEntryMatch<E> =
  | { kind: "none" }
  | { kind: "one"; entry: E }
  | { kind: "unsure"; reason: "fullPage" }
  | { kind: "unsure"; reason: "manyKeys"; entry: E }
  | { kind: "unsure"; reason: "severalKeyed"; entries: E[] };

/**
 * The record's own entry among those read, found by its key. A full page may hide more entries,
 * an entry carrying another key beside it is never taken as the record's own, and several keyed
 * entries leave it unsure. A voided entry keeps its memo at a zero total, so a $0 entry counts
 * only when `zeroMayBeOwn`.
 */
export function ownEntryOf<E extends { TotalAmt: number; PrivateNote?: string }>(
  read: { entries: E[]; full: boolean },
  key: QbKey,
  zeroMayBeOwn: boolean,
): OwnEntryMatch<E> {
  if (read.full) return { kind: "unsure", reason: "fullPage" };
  const keyed = read.entries.filter((e) => appKeysOf(e).includes(key) && (e.TotalAmt !== 0 || zeroMayBeOwn));
  const shared = keyed.find((e) => appKeysOf(e).length > 1);
  if (shared) return { kind: "unsure", reason: "manyKeys", entry: shared };
  if (keyed.length > 1) return { kind: "unsure", reason: "severalKeyed", entries: keyed };
  return keyed.length ? { kind: "one", entry: keyed[0] } : { kind: "none" };
}

/**
 * Each key of `lane` the entries carry, in reading order, with the id of the record that has the
 * key; `id` is undefined when none does. A voided entry keeps its memo at a zero total, so a $0
 * entry is skipped.
 */
export function strayEntries<E extends { TotalAmt: number; PrivateNote?: string }, Id>(
  entries: readonly E[],
  idByKey: ReadonlyMap<string, Id>,
  lane: string,
): { entry: E; id: Id | undefined }[] {
  return entries
    .filter((entry) => entry.TotalAmt !== 0)
    .flatMap((entry) =>
      appKeysOf(entry)
        .filter((key) => key.startsWith(`${lane}:`))
        .map((key) => ({ entry, id: idByKey.get(key) })),
    );
}
