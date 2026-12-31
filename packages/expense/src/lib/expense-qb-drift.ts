// Drift detection: re-reads each QuickBooks entry the app created or matched and flags finance
// when it was edited or removed in QuickBooks afterwards. Read-only: QuickBooks is never changed.
import { dollarsToCents, sumCents } from "@checkin/money";
import { MAX_DRIFT_CHECKS_PER_RUN, appKeyOf, qbKey, todaysSlice, type QboBill, type QboPurchase } from "@checkin/quickbooks";
import type { ExpensePosting } from "../contract";
import type { ExpenseQbTxnEntity } from "../generated/prisma/enums";
import { db } from "../db";
import { getExpenseRuntime, getOrgId } from "../runtime";
import { raiseFlag } from "../services/flagService";
import { writeAudit } from "./audit";
import { SYSTEM_ACTOR } from "./system-actor";
import { lineCents, type LineAmounts } from "../qb-write";
import type { Expense, ExpenseLineItem } from "../db/schema";
import { logError } from "./logger";
import { qbStatesWhere } from "./qb-match-states";

export type DriftField = "missing" | "amount" | "date" | "key" | "accounts" | "vendor";

/** What the app expects of one expense's entry: as the drain posted it, or as it was when matched. */
export interface PostedEntry {
  /** The entry's app key; undefined on a hand-booked entry, which carries none. */
  key: string | undefined;
  amountCents: number;
  /** Each line's account id; undefined on a matched entry, whose accounts are finance's. */
  accounts?: string[];
  /** The Bill's Vendor; null when the entry has none to check. */
  vendorId: string | null;
  /** The entry's date; undefined on a baseline stored before dates were compared. */
  txnDate?: string;
}

const sorted = (ids: (string | undefined)[]) => ids.map((id) => id ?? "").sort();

const lineAccounts = (entry: QboPurchase | QboBill) =>
  (entry.Line ?? []).filter((l) => l.AccountBasedExpenseLineDetail).map((l) => l.AccountBasedExpenseLineDetail?.AccountRef?.value);

/** The fields of a QuickBooks entry that no longer match what was posted; `missing` when it is gone. */
export function driftOf(posted: PostedEntry, entry: QboPurchase | QboBill | undefined): DriftField[] {
  if (!entry) return ["missing"];
  const drift: DriftField[] = [];
  if (dollarsToCents(entry.TotalAmt) !== posted.amountCents) drift.push("amount");
  if (posted.txnDate !== undefined && entry.TxnDate !== posted.txnDate) drift.push("date");
  if (appKeyOf(entry) !== posted.key) drift.push("key");
  if (posted.accounts && sorted(lineAccounts(entry)).join() !== sorted(posted.accounts).join()) drift.push("accounts");
  if (posted.vendorId !== null && entry.VendorRef?.value !== posted.vendorId) drift.push("vendor");
  return drift;
}

/** A matched entry's baseline: the entry as QuickBooks holds it now. */
export function baselineOf(entry: QboPurchase | QboBill): PostedEntry {
  return {
    key: appKeyOf(entry),
    amountCents: dollarsToCents(entry.TotalAmt),
    accounts: sorted(lineAccounts(entry)),
    vendorId: entry.VendorRef?.value ?? null,
    txnDate: entry.TxnDate,
  };
}

/**
 * The baseline to store on a match, as JSON, from the read that matched the entry, so an edit
 * after that read is drift. A hand entry carries no key.
 */
export function matchedBaseline(entry: { amountCents: number; txnDate: string; vendorId: string | null }): string {
  const baseline: PostedEntry = { key: undefined, amountCents: entry.amountCents, vendorId: entry.vendorId, txnDate: entry.txnDate };
  return JSON.stringify(baseline);
}

/** What QuickBooks shows for each drifted field, as JSON; equal JSON means the same drift. */
export function observedOf(entry: QboPurchase | QboBill | undefined, drift: DriftField[]): string {
  if (!entry) return JSON.stringify({ missing: true });
  const shown: Record<DriftField, unknown> = {
    missing: false,
    amount: dollarsToCents(entry.TotalAmt),
    date: entry.TxnDate,
    key: appKeyOf(entry) ?? null,
    accounts: sorted(lineAccounts(entry)),
    vendor: entry.VendorRef?.value ?? null,
  };
  return JSON.stringify(Object.fromEntries(drift.map((field) => [field, shown[field]])));
}

/**
 * Raises QB_DRIFT with the drifted field names, storing what QuickBooks showed for them; an open
 * flag keeps the latest values. Drift finance checked off stays checked off only while
 * QuickBooks still shows the values last stored.
 */
async function flagDrift(expenseId: string, drift: DriftField[], entry: QboPurchase | QboBill | undefined): Promise<void> {
  const detail = drift.join(", ");
  const observed = observedOf(entry, drift);
  const existing = await db.expenseFlag.findFirst({ where: { expenseId, kind: "QB_DRIFT" } });
  if (existing?.observed === observed) return;
  if (existing && !existing.checkedOffAt) {
    await db.expenseFlag.update({ where: { id: existing.id }, data: { detail, observed } });
    return;
  }
  await raiseFlag(expenseId, "QB_DRIFT", detail, db, observed);
}

/** The entry `qbTxnId`, read by id so a re-dated entry is still found; undefined when it is gone. */
async function readEntry(posting: ExpensePosting, entity: ExpenseQbTxnEntity | null, qbTxnId: string): Promise<QboPurchase | QboBill | undefined> {
  const [entry] = entity === "Bill" ? await posting.client.billsByIds([qbTxnId]) : await posting.client.purchasesByIds([qbTxnId]);
  return entry;
}

/**
 * Closes an expense's open QB_DRIFT once its entry matches again, as checked off by the system.
 * The close matches the `observed` read, so a concurrent check-off or a new drift wins, and clears
 * it, so the same drift returning reopens the flag.
 */
async function closeResolvedDrift(expenseId: string, now: Date): Promise<boolean> {
  const open = await db.expenseFlag.findFirst({ where: { expenseId, kind: "QB_DRIFT", checkedOffAt: null } });
  if (!open) return false;
  const notes = `Resolved in QuickBooks ${await getExpenseRuntime().orgDay(now)}`;
  return db.$transaction(async (tx) => {
    const { count } = await tx.expenseFlag.updateMany({
      where: { id: open.id, checkedOffAt: null, observed: open.observed },
      data: { checkedOffAt: now, checkedOffByUserId: SYSTEM_ACTOR.userId, checkedOffByUsername: SYSTEM_ACTOR.username, notes, observed: null },
    });
    if (count > 0) await writeAudit(tx, SYSTEM_ACTOR, { expenseId, action: "flag_checked_off", valueAfter: "QB_DRIFT", notes });
    return count > 0;
  });
}

export type DriftCounts = { checked: number; drifted: number; resolved: number; failed: number };

type ExpectedOf = Pick<Expense, "id" | "qbMatchState" | "qbTxnEntity" | "qbVendorId" | "receiptDate" | "qbMatchBaseline" | "tipCents" | "qbTipAccountId" | "feeCents" | "qbFeeAccountId">;

/**
 * What QuickBooks should hold for an expense: for a CREATED one, what the drain posted from its
 * lines; for a MATCHED one, its stored baseline. Null when there is nothing to compare yet.
 */
export function expectedEntryOf(expense: ExpectedOf, lines: (LineAmounts & Pick<ExpenseLineItem, "qbAccountId">)[]): PostedEntry | null {
  if (expense.qbMatchState === "MATCHED") return expense.qbMatchBaseline ? (JSON.parse(expense.qbMatchBaseline) as PostedEntry) : null;
  if (expense.qbMatchState !== "CREATED") return null;
  return {
    key: qbKey("expense", expense.id),
    amountCents: sumCents(...lines.map(lineCents), expense.tipCents, expense.feeCents),
    // Lines the app never recorded an account for (an entry finance linked as the app's own) are not compared.
    accounts: lines.every((l) => l.qbAccountId) && (expense.tipCents === 0 || expense.qbTipAccountId) && (expense.feeCents === 0 || expense.qbFeeAccountId)
      ? [...lines.map((l) => l.qbAccountId ?? ""), ...(expense.qbTipAccountId ? [expense.qbTipAccountId] : []), ...(expense.qbFeeAccountId ? [expense.qbFeeAccountId] : [])]
      : undefined,
    vendorId: expense.qbTxnEntity === "Bill" ? expense.qbVendorId : null,
    txnDate: expense.receiptDate ?? undefined,
  };
}

/**
 * The cron's drift step over CREATED and MATCHED expenses. A created entry is compared with what
 * the drain posted, its date included, a matched one with its baseline; a matched entry with no
 * baseline stores one on this read and raises nothing. Each entry is read by its id. An open QB_DRIFT whose entry matches
 * again is closed. Capped; returns counts only.
 */
export async function checkQbDrift(now = new Date()): Promise<DriftCounts | "unbound"> {
  const posting = await getExpenseRuntime().quickbooks.posting();
  if (!posting) return "unbound";
  const inQb = await db.expense.findMany({
    where: { orgId: await getOrgId(), qbMatchState: { in: qbStatesWhere("booked") }, qbTxnId: { not: null }, receiptDate: { not: null } },
    orderBy: { id: "asc" },
    select: { id: true },
  });

  const counts: DriftCounts = { checked: 0, drifted: 0, resolved: 0, failed: 0 };
  for (const { id } of todaysSlice(inQb, MAX_DRIFT_CHECKS_PER_RUN, now)) {
    try {
      const expense = await db.expense.findUniqueOrThrow({ where: { id } });
      const lines = expense.qbMatchState === "CREATED" ? await db.expenseLineItem.findMany({ where: { expenseId: id } }) : [];
      const expected = expectedEntryOf(expense, lines);
      const entry = await readEntry(posting, expense.qbTxnEntity, expense.qbTxnId!);
      counts.checked++;
      if (!expected && entry) {
        await db.expense.update({ where: { id }, data: { qbMatchBaseline: JSON.stringify(baselineOf(entry)) } });
        continue;
      }
      const drift: DriftField[] = expected ? driftOf(expected, entry) : ["missing"];
      if (drift.length === 0) {
        if (await closeResolvedDrift(id, now)) counts.resolved++;
        continue;
      }
      counts.drifted++;
      await flagDrift(id, drift, entry);
    } catch (err) {
      counts.failed++;
      logError("qb_drift_check_failed", { expenseId: id }, err);
    }
  }
  return counts;
}
