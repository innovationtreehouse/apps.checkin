// Expense's side of match-before-create (QB-2). The shared find-or-create in
// @checkin/quickbooks is stateless; expense hands it the closed-books gate and the ids it must skip.
import { QUICKBOOKS_UNSURE, ownEntryOf, postFailure, qbKey, shiftDate, type PostFailure, type QboPurchase, type QuickBooksClient } from "@checkin/quickbooks";
import { ExpenseHoldStatus } from "../generated/prisma/enums";
import { db, isUniqueConstraintError, type Db } from "../db";
import type { ExpenseState } from "../db/schema";
import { readExpenseSettings } from "./settingsService";
import type { ExpensePrincipal, QbTxn } from "../contract";
import { getExpenseRuntime, getOrgId } from "../runtime";
import { logError } from "../lib/logger";
import { sendOutcomeNotices } from "../lib/outcome-notices";
import { advanceWorkflowInTx, type Actor } from "../lib/workflow-engine";
import { writeAudit, writeOrgAudit } from "../lib/audit";
import { matchedBaseline } from "../lib/expense-qb-drift";
import { actorOf, callerId } from "../lib/caller";
import { isConflicted, lockExpense, storedTaxWaits, unsignedLines, waitsForBoardApproval } from "../lib/signoff-facts";
import { reimburseeUnknown } from "../lib/signoff";
import { requireFinance } from "./approvalService";
import { SKIPPED_CHECK_OFF, checkOffHeldOnPost, checkOffOnLink } from "./flagService";
import { ServiceError, isServiceError } from "@checkin/component-kit";

/** Finance approves an expense's waiting tax before the expense is matched or linked. */
const TAX_WAITS = "The expense's tax waits on finance; approve the tax first";

/** A reimbursement matches a Bill; every other line matches a Purchase. */
export type QbMatchEntity = "Bill" | "Purchase";

/**
 * Claims a QuickBooks entry for an expense or a line inside the caller's transaction; false when
 * it is already claimed. Never throws on a conflict, so the caller's transaction stays usable.
 */
export async function claimQbTxn(tx: Db, orgId: string, qbTxnEntity: string, qbTxnId: string): Promise<boolean> {
  const { count } = await tx.expenseQbClaim.createMany({ data: [{ orgId, qbTxnEntity, qbTxnId }], skipDuplicates: true });
  return count === 1;
}

/** What QuickBooks holds under an expense's key since its first create attempt. */
export type OwnEntry =
  | { kind: "none" }
  | { kind: "own"; entry: QboPurchase }
  | { kind: "held"; note: string }
  | { kind: "unsure"; note: string }
  | { kind: "failed"; note: string; failure: PostFailure };

/**
 * For an expense the app may already have created in QuickBooks: every `entity` QuickBooks created
 * since its first attempt, kept to those carrying its key. Creation time does not change when
 * finance edits the date, so a re-dated entry is still found. A voided entry keeps its memo at a
 * zero total, so a $0 entry is ignored unless the expense's own total, `totalCents`, is $0 too. An
 * entry carrying another key beside it, several keyed entries, or a full page is unsure; an entry
 * another expense or line holds is held.
 */
export async function lookupOwnEntry(
  client: QuickBooksClient,
  orgId: string,
  expenseId: string,
  entity: QbMatchEntity,
  since: Date,
  totalCents: number,
): Promise<OwnEntry> {
  let read: { entries: QboPurchase[]; full: boolean };
  try {
    read = await client.createdSince(entity, since);
  } catch (err) {
    const failure = postFailure(err);
    return { kind: "failed", note: `the app may already have booked this expense: the QuickBooks read failed (${failure.error.slice(0, 200)})`, failure };
  }
  const found = ownEntryOf(read, qbKey("expense", expenseId), totalCents === 0);
  if (found.kind === "none") return found;
  if (found.kind === "unsure") {
    const why =
      found.reason === "fullPage" ? `QuickBooks returned a full page of ${entity}s created since its first attempt`
      : found.reason === "manyKeys" ? `${entity} ${found.entry.Id} carries more than one app key`
      : `${entity}s ${found.entries.map((e) => e.Id).join(", ")} carry its key`;
    return { kind: "unsure", note: `the app may already have booked this expense: ${why}` };
  }
  const { entry } = found;
  const [expense, line] = await Promise.all([
    db.expense.findFirst({ where: { orgId, qbTxnEntity: entity, qbTxnId: entry.Id, id: { not: expenseId } }, select: { id: true } }),
    db.expenseLineItem.findFirst({ where: { qbTxnEntity: entity, qbTxnId: entry.Id, expense: { orgId } }, select: { expenseId: true } }),
  ]);
  if (expense) return { kind: "held", note: `app entry ${entity} ${entry.Id} is held by expense ${expense.id}` };
  if (line) return { kind: "held", note: `app entry ${entity} ${entry.Id} is held by a line of expense ${line.expenseId}` };
  return { kind: "own", entry };
}

/** QuickBooks ids of one entity type held by any expense or line. */
export async function claimedQbTxnIds(orgId: string, qbTxnEntity: string): Promise<string[]> {
  const rows = await db.expenseQbClaim.findMany({ where: { orgId, qbTxnEntity }, select: { qbTxnId: true } });
  return rows.map((r) => r.qbTxnId);
}

export interface QbMatchInputs {
  /** QuickBooks ids of the entity type already claimed by an expense or a line, or excluded by finance: never a candidate. */
  skipIds: string[];
}

/** QuickBooks ids of one entity type finance excluded from matching. */
export async function excludedQbTxnIds(orgId: string, qbTxnEntity: QbMatchEntity): Promise<string[]> {
  const rows = await db.expenseQbMatchExclusion.findMany({
    where: { orgId, qbTxnEntity },
    select: { qbTxnId: true },
  });
  return rows.map((r) => r.qbTxnId);
}

export async function qbMatchInputs(entity: QbMatchEntity): Promise<QbMatchInputs> {
  const orgId = await getOrgId();
  const [claimed, excluded] = await Promise.all([claimedQbTxnIds(orgId, entity), excludedQbTxnIds(orgId, entity)]);
  return { skipIds: [...claimed, ...excluded] };
}

/** Finance permanently removes a QuickBooks transaction from matching, with a reason. */
export async function excludeQbTxn(principal: ExpensePrincipal, qbTxnEntity: QbMatchEntity, qbTxnId: string, reason: string): Promise<void> {
  requireFinance(principal);
  const actor = actorOf(principal);
  if (!reason.trim()) throw new ServiceError(400, "A reason is required");
  const orgId = await getOrgId();
  try {
    await db.$transaction(async (tx) => {
      await tx.expenseQbMatchExclusion.create({
        data: { orgId, qbTxnEntity, qbTxnId, reason: reason.trim(), excludedByUserId: actor.userId, excludedByUsername: actor.username },
      });
      await writeOrgAudit(tx, orgId, actor, { entityType: "qb_txn", entityId: `${qbTxnEntity}:${qbTxnId}`, action: "excluded", after: { reason: reason.trim() } });
    });
  } catch (err) {
    if (isUniqueConstraintError(err)) throw new ServiceError(409, "Already excluded");
    throw err;
  }
}

async function loadExpense(expenseId: string) {
  const expense = await db.expense.findFirst({ where: { id: expenseId, orgId: await getOrgId() }, include: { lineItems: true } });
  if (!expense) throw new ServiceError(404, "Expense not found");
  return expense;
}

/** Expense states that may still be linked to an existing QuickBooks entry. */
const MATCHABLE_STATES = ["UNMATCHED", "AMBIGUOUS", "UNBOOKED", "POST_FAILED", "NEEDS_FINANCE"];

/**
 * The total the poster would book: every line plus the expense's tax, shipping, tip and fee, less its discount.
 * Read from the expense, since line allocations are set only once the expense is processed.
 */
function postedTotalCents(expense: Awaited<ReturnType<typeof loadExpense>>): number {
  const lines = expense.lineItems.reduce((sum, l) => sum + l.totalPriceCents, 0);
  return lines + expense.taxCents + expense.shippingCents + expense.tipCents + expense.feeCents - expense.discountCents;
}

async function candidatesFor(expense: Awaited<ReturnType<typeof loadExpense>>): Promise<{ entity: QbMatchEntity; txns: QbTxn[] }> {
  const entity: QbMatchEntity = expense.needsReimbursement ? "Bill" : "Purchase";
  const date = expense.receiptDate;
  if (!date) return { entity, txns: [] };
  const { qbMatchWindowDays } = await readExpenseSettings(db, expense.orgId);
  const from = shiftDate(date, -qbMatchWindowDays);
  const to = shiftDate(date, qbMatchWindowDays);
  const { reader, refs } = getExpenseRuntime().quickbooks;
  // Read before the refs check, so QuickBooks being off answers 503, never an empty list.
  const txns = await (entity === "Bill" ? reader.billsBetween(from, to) : reader.purchasesBetween(from, to));
  const personId = expense.reimburseePersonId;
  const expectedRef =
    entity === "Bill" ? (personId === null ? null : await refs.vendorIdFor(personId)) : await refs.paymentAccountId();
  if (expectedRef === null) return { entity, txns: [] };
  const skip = new Set((await qbMatchInputs(entity)).skipIds);
  const totalCents = postedTotalCents(expense);
  const matches = (t: QbTxn) =>
    t.totalCents === totalCents &&
    t.txnDate >= from &&
    t.txnDate <= to &&
    (entity === "Bill" ? t.vendorRef : t.accountRef) === expectedRef &&
    !skip.has(t.id);
  return { entity, txns: txns.filter(matches) };
}

/**
 * QuickBooks entries an expense may match: a Bill for a reimbursement, else a Purchase, of the
 * total the poster would book, inside the window around its receipt date, booked against the
 * expected vendor or payment account, never claimed or excluded.
 */
export async function qbCandidates(principal: ExpensePrincipal, expenseId: string): Promise<QbTxn[]> {
  requireFinance(principal);
  return (await candidatesFor(await loadExpense(expenseId))).txns;
}

/** A refusal because the app can't tell whether QuickBooks already holds its entry for the expense. */
const unsure = (status: number, message: string) => new ServiceError(status, message, QUICKBOOKS_UNSURE);

/** Refuses when the expense changed step since finance's action read it. */
function refuseMoved(read: { stage: ExpenseState }, current: { stage: ExpenseState }): void {
  if (current.stage !== read.stage) throw new ServiceError(409, "The expense changed meanwhile; reload and try again");
}

type ClosingExpense = { id: string; orgId: string; stage: ExpenseState };

/** Closes an expense that could not be prepared, in the transaction that settles it. An expense past preparation is left as it is. */
async function closeFailedPreparation(tx: Db, expense: ClosingExpense, actor: Actor, notToBook = false): Promise<void> {
  if (expense.stage === "qb_error") await closeUnposted(tx, expense, "settleByFinance", actor, notToBook);
}

/**
 * Closes an open expense the app won't post: its open account holds are resolved and it moves to
 * qb_complete with no outbox row, so nothing books it later. Call it under the expense's lock, and
 * hand over the email it owes after commit.
 */
async function closeUnposted(tx: Db, expense: ClosingExpense, event: "settleByFinance" | "skipBeforeBoard", actor: Actor, notToBook: boolean): Promise<void> {
  await tx.expenseHold.updateMany({ where: { expenseId: expense.id, status: ExpenseHoldStatus.PENDING }, data: { status: ExpenseHoldStatus.RESOLVED, resolvedAt: new Date() } });
  await advanceWorkflowInTx(tx, { expenseId: expense.id, orgId: expense.orgId, currentState: expense.stage, event, actor, action: "qb_settled_by_finance", notToBook });
}

/** The posting client; one that is missing or can't be obtained, such as on a revoked login, is unsure. */
async function clientForLookup(expenseId: string): Promise<QuickBooksClient> {
  const posting = await getExpenseRuntime().quickbooks.posting().catch((err: unknown) => {
    logError("qb_lookup_client_failed", { expenseId }, err);
    throw unsure(503, "QuickBooks could not be reached to check whether the app already booked this expense");
  });
  if (!posting) throw unsure(503, "QuickBooks is not connected");
  return posting.client;
}

/**
 * Before finance matches or skips an expense whose create may already have landed, look for the app's
 * own entry. Found → the expense is linked to it as CREATED, in place of the action, and the entry's id
 * is returned. QuickBooks not reachable, the read failed, the entry held by another record, or unsure →
 * refused with QUICKBOOKS_UNSURE. Nothing found, or never attempted → null, and the action goes ahead.
 */
async function linkOwnFirst(expense: Awaited<ReturnType<typeof loadExpense>>, entity: QbMatchEntity, principal: ExpensePrincipal, action: "match" | "skip"): Promise<string | null> {
  if (!expense.qbCreateAttemptedAt) return null;
  const client = await clientForLookup(expense.id);
  const own = await lookupOwnEntry(client, expense.orgId, expense.id, entity, expense.qbCreateAttemptedAt, postedTotalCents(expense));
  switch (own.kind) {
    case "none":
      return null;
    case "failed":
      throw unsure(503, own.note);
    case "held":
    case "unsure":
      throw unsure(409, own.note);
    case "own":
      break;
  }
  const qbTxnId = own.entry.Id;
  try {
    await db.$transaction(async (tx) => {
      // Linking books the expense as much as a match does, so it takes the same sign-offs and tax check, read under the lock.
      await lockExpense(tx, expense.id);
      const current = await tx.expense.findUniqueOrThrow({ where: { id: expense.id } });
      refuseMoved(expense, current);
      if (reimburseeUnknown(current) || (await unsignedLines(tx, current)).size > 0) {
        throw new ServiceError(409, "Expense is missing a required sign-off or the Board's approval");
      }
      if (await storedTaxWaits(tx, expense.id)) throw new ServiceError(409, TAX_WAITS);
      const linked = await tx.expense.updateMany({
        where: { id: expense.id, qbTxnId: null, qbMatchState: { in: MATCHABLE_STATES } },
        data: { qbMatchState: "CREATED", qbFirstFailedAt: null, qbLastError: null, qbFaultText: null, qbTransientFailures: 0, qbTxnId, qbTxnEntity: entity, qbVendorId: entity === "Bill" ? own.entry.VendorRef?.value ?? null : null },
      });
      if (linked.count === 0) throw new ServiceError(409, "Expense is already linked to QuickBooks");
      if (!(await claimQbTxn(tx, expense.orgId, entity, qbTxnId))) throw new ServiceError(409, "That QuickBooks entry is already claimed");
      await checkOffOnLink(tx, expense.id, entity, qbTxnId);
      await writeAudit(tx, actorOf(principal), {
        expenseId: expense.id,
        action: "qb_created",
        fieldChanged: "qbMatchState",
        valueBefore: expense.qbMatchState,
        valueAfter: `CREATED:${qbTxnId}`,
        notes: `the app had already booked this expense as ${entity} ${qbTxnId}; the ${action} was not applied`,
      });
      await closeFailedPreparation(tx, current, actorOf(principal));
    });
  } catch (err) {
    if (isUniqueConstraintError(err)) throw new ServiceError(409, `The app's QuickBooks ${entity} ${qbTxnId} is already claimed by another expense`);
    throw err;
  }
  if (expense.stage === "qb_error") await sendOutcomeNotices([expense.id]);
  return qbTxnId;
}

/**
 * Finance links an expense to an existing QuickBooks entry; an entry is claimed once across expenses and lines.
 * The entry must be one of the expense's own candidates, every line fully signed off, and no tax waiting on finance. An
 * expense whose create may already have landed links to the app's own entry first, when there is one.
 * A matched expense holds a qbTxnId, so the poster never books it again. One that could not be prepared
 * moves to qb_complete with the match.
 */
export async function matchExpenseToQb(principal: ExpensePrincipal, expenseId: string, qbTxnId: string): Promise<void> {
  requireFinance(principal);
  const actor = actorOf(principal);
  const expense = await loadExpense(expenseId);
  if (expense.qbTxnId) throw new ServiceError(409, "Expense is already linked to QuickBooks");
  if (!MATCHABLE_STATES.includes(expense.qbMatchState) || expense.stage === "rejected" || expense.backfill) {
    throw new ServiceError(409, "Expense is not in a state that can be matched");
  }
  const entity: QbMatchEntity = expense.needsReimbursement ? "Bill" : "Purchase";
  if (await linkOwnFirst(expense, entity, principal, "match")) return;
  const { txns } = await candidatesFor(expense);
  const picked = txns.find((t) => t.id === qbTxnId);
  if (!picked) throw new ServiceError(409, "That QuickBooks entry is not a candidate for this expense");
  const qbMatchBaseline = matchedBaseline({ amountCents: picked.totalCents, txnDate: picked.txnDate, vendorId: entity === "Bill" ? picked.vendorRef : null });
  try {
    await db.$transaction(async (tx) => {
      // Sign-offs are read under the expense lock, so a concurrent void cannot slip past the check.
      await lockExpense(tx, expenseId);
      const current = (await tx.expense.findUnique({ where: { id: expenseId } }))!;
      refuseMoved(expense, current);
      if (reimburseeUnknown(current) || (await unsignedLines(tx, current)).size > 0) {
        throw new ServiceError(409, "Expense is missing a required sign-off or the Board's approval");
      }
      if (await storedTaxWaits(tx, expenseId)) throw new ServiceError(409, TAX_WAITS);
      const linked = await tx.expense.updateMany({
        where: { id: expenseId, qbTxnId: null, qbMatchState: { in: MATCHABLE_STATES } },
        data: { qbMatchState: "MATCHED", qbFirstFailedAt: null, qbLastError: null, qbFaultText: null, qbTransientFailures: 0, qbTxnId, qbTxnEntity: entity, qbMatchBaseline },
      });
      if (linked.count === 0) throw new ServiceError(409, "Expense is already linked to QuickBooks");
      if (!(await claimQbTxn(tx, current.orgId, entity, qbTxnId))) throw new ServiceError(409, "That QuickBooks entry is already claimed");
      await checkOffOnLink(tx, expenseId, entity, qbTxnId);
      await writeAudit(tx, actor, {
        expenseId,
        action: "qb_matched",
        fieldChanged: "qbMatchState",
        valueBefore: current.qbMatchState,
        valueAfter: `MATCHED:${qbTxnId}`,
      });
      await closeFailedPreparation(tx, current, actor);
    });
  } catch (err) {
    if (isUniqueConstraintError(err)) throw new ServiceError(409, "That QuickBooks entry is already claimed by another expense");
    throw err;
  }
  if (expense.stage === "qb_error") await sendOutcomeNotices([expenseId]);
}

/** States waiting on finance's decision. POST_FAILED is not one: it is a post on its way. */
const SKIPPABLE_STATES = ["UNBOOKED", "AMBIGUOUS", "NEEDS_FINANCE"];

/** Why finance skips an expense: it is in QuickBooks by hand, or it should not be there at all. */
export const SKIP_BASES = ["booked_by_hand", "not_to_book"] as const;

export interface SkipInput {
  basis: (typeof SKIP_BASES)[number];
  reason: string;
  /** Finance checked QuickBooks themselves: skip even when the app can't tell whether it booked the expense. */
  checkedQuickBooks?: boolean;
}

async function latestAuditId(client: Db, expenseId: string): Promise<number | null> {
  return (await client.expenseAuditLog.findFirst({ where: { expenseId }, orderBy: { id: "desc" }, select: { id: true } }))?.id ?? null;
}

async function refuseConflictedSkip(principal: ExpensePrincipal, expense: { submitterId: number; reimburseePersonId: number | null }): Promise<void> {
  if (await isConflicted(expense, callerId(principal))) {
    throw new ServiceError(403, "You cannot skip an expense that you or your household submitted or would be reimbursed for");
  }
}

/**
 * Finance skips an expense with a basis and a reason: it leaves the queue for good, and the drain never
 * posts or matches it again. One that could not be prepared, or that waits for the Board's approval,
 * moves to qb_complete with the skip, owing no outcome email when it is not to be booked. While it waits
 * for the Board, not to be booked is the only basis, so a skip never stands in for the decision. An expense whose create may have landed looks for the app's own entry first;
 * found, it is linked in place of the skip and the refusal names the entry, unless the expense's tax
 * waits on finance, when the skip is refused with nothing linked. Finance's confirmation that they
 * checked QuickBooks stands in only for a look that couldn't tell. Every post writes an
 * audit row, so a new one, a changed state or a moved attempt stamp since the read means a create
 * may have landed meanwhile, and the skip is refused.
 */
export async function skipExpenseQb(principal: ExpensePrincipal, expenseId: string, input: SkipInput): Promise<void> {
  requireFinance(principal);
  const why = input.reason.trim();
  if (!why) throw new ServiceError(400, "A reason is required to skip");
  const expense = await loadExpense(expenseId);
  const auditBefore = await latestAuditId(db, expenseId);
  if (expense.qbTxnId) throw new ServiceError(409, "Expense is already linked to QuickBooks");
  const unprepared = expense.stage === "qb_error";
  const beforeBoard = !unprepared && (await waitsForBoardApproval(db, expense));
  const skippable = unprepared || beforeBoard ? expense.qbMatchState !== "POSTING" : SKIPPABLE_STATES.includes(expense.qbMatchState);
  if (!skippable || expense.stage === "rejected" || expense.backfill) {
    throw new ServiceError(409, "Expense is not in a state that can be skipped");
  }
  await refuseConflictedSkip(principal, expense);
  if (beforeBoard && input.basis !== "not_to_book") {
    throw new ServiceError(409, "The expense waits for the Board's approval: record that first, or skip it as not to be booked");
  }
  const entity: QbMatchEntity = expense.needsReimbursement ? "Bill" : "Purchase";
  let own: string | null = null;
  let unsureWhy: string | null = null;
  try {
    own = await linkOwnFirst(expense, entity, principal, "skip");
  } catch (err) {
    if (!input.checkedQuickBooks || !isServiceError(err) || err.code !== QUICKBOOKS_UNSURE) throw err;
    unsureWhy = err.message;
  }
  if (own) throw new ServiceError(409, `Not skipped: the app had already booked this expense as QuickBooks ${entity} ${own}, and it is now linked to that entry`);
  await db.$transaction(async (tx) => {
    await lockExpense(tx, expenseId);
    const current = await tx.expense.findUniqueOrThrow({ where: { id: expenseId } });
    await refuseConflictedSkip(principal, current);
    if (
      current.qbTxnId !== null ||
      current.stage !== expense.stage ||
      current.qbMatchState !== expense.qbMatchState ||
      (await latestAuditId(tx, expenseId)) !== auditBefore ||
      current.qbCreateAttemptedAt?.getTime() !== expense.qbCreateAttemptedAt?.getTime()
    ) {
      throw new ServiceError(409, "The app may have tried to book this expense meanwhile; reload and try again");
    }
    if (beforeBoard && !(await waitsForBoardApproval(tx, current))) {
      throw new ServiceError(409, "The expense no longer waits for the Board's approval; reload and try again");
    }
    await tx.expense.update({ where: { id: expenseId }, data: { qbMatchState: "SKIPPED", qbFirstFailedAt: null, qbLastError: null, qbFaultText: null, qbTransientFailures: 0 } });
    await checkOffHeldOnPost(tx, expenseId, SKIPPED_CHECK_OFF);
    await writeAudit(tx, actorOf(principal), {
      expenseId,
      action: "qb_skipped",
      fieldChanged: "qbMatchState",
      valueBefore: current.qbMatchState,
      valueAfter: `SKIPPED:${input.basis}`,
      notes: unsureWhy === null ? why : `${why}; checkedQuickBooks: ${unsureWhy}`,
    });
    const notToBook = input.basis === "not_to_book";
    if (beforeBoard) await closeUnposted(tx, current, "skipBeforeBoard", actorOf(principal), notToBook);
    else await closeFailedPreparation(tx, current, actorOf(principal), notToBook);
  });
  if (unprepared || beforeBoard) await sendOutcomeNotices([expenseId]);
}
