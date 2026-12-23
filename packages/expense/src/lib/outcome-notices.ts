// Emails telling a receipt's uploader, and the person reimbursed when that is someone else, how its
// expense ended. Each is owed in the transition into the final state and handed to the host's email
// outbox right after it commits; the daily sweep hands over any never tried. A hand-over that fails
// leaves the notice stuck on the Problems list until a person retries it. Each copy's outbox key is
// fixed, so a second hand-over writes nothing, and a send that fails is the outbox's stuck item. The
// host decides whether a copy reaches anyone.
import { ServiceError } from "@checkin/component-kit";
import { db, type Tx as ExpenseTx } from "../db";
import type { OutcomeMail, OutcomeNotice } from "../contract";
import { getExpenseRuntime, getOrgId } from "../runtime";
import { withLiveParties } from "./livePeople";

/** Notices handed over per sweep; the rest wait for the next run. */
export const OUTCOME_CAP = 50;

/** Owed and never tried. A row with `claimedAt` set was tried outside the outbox and is never handed over. */
const OWED = { doneAt: null, claimedAt: null, firstFailedAt: null };
/** A notice whose hand-over failed and waits for a person's Retry. */
export const STUCK_NOTICE = { doneAt: null, claimedAt: null, firstFailedAt: { not: null } };
/** What a Retry answers when the hand-over failed again. */
export const HAND_OVER_FAILED_AGAIN = "Retried, and the email could not be handed to the outbox again";

/** Why this expense's outcome email could not be handed over, when it is stuck; null otherwise. */
export async function stuckNoticeReason(expenseId: string): Promise<{ failureReason: string | null } | null> {
  return db.expenseOutcomeNotice.findFirst({ where: { orgId: await getOrgId(), expenseId, ...STUCK_NOTICE }, select: { failureReason: true } });
}

type Recipient = "uploader" | "reimbursee";
type Counts = { handedOver: number; failed: number };
type Tx = Pick<ExpenseTx, "expense" | "expenseOutcomeNotice">;

/** The outbox key of one copy of one notice. */
export const outcomeKey = (notice: Pick<OutcomeNotice, "receiptId" | "outcome">, to: Recipient): string => `expense-outcome-${notice.receiptId}-${notice.outcome}-${to}`;

/** The outcome a final state owes an email for; other states owe none. */
const OUTCOME_OF: Record<string, OutcomeNotice["outcome"]> = {
  rejected: "expense_line_rejected",
  qb_complete: "reimbursement_complete",
};

/** Whether entering this state owes an outcome notice. */
export function owesOutcome(state: string): boolean {
  return state in OUTCOME_OF;
}

/**
 * Records the outcome's email as owed, inside the transition's transaction; a replay records
 * nothing more. A card charge's or a backfill's completion is recorded as owing nothing, as is
 * one finance settled as not to be booked (`notToBook`).
 */
export async function oweOutcomeNotice(tx: Tx, expenseId: string, state: string, notToBook = false): Promise<void> {
  const outcome = OUTCOME_OF[state];
  if (!outcome) return;
  const expense = await tx.expense.findUniqueOrThrow({ where: { id: expenseId }, select: { orgId: true, needsReimbursement: true, backfill: true } });
  const owesNothing = outcome === "reimbursement_complete" && (!expense.needsReimbursement || expense.backfill || notToBook);
  await tx.expenseOutcomeNotice.createMany({
    data: [{ orgId: expense.orgId, expenseId, event: outcome, doneAt: owesNothing ? new Date() : null }],
    skipDuplicates: true,
  });
}

/** The notice and the copies it still owes; a copy stamped sent went out before the outbox and is never handed over. */
async function noticeOf(id: number): Promise<{ notice: OutcomeNotice; copies: Recipient[] }> {
  const row = await db.expenseOutcomeNotice.findUniqueOrThrow({ where: { id } });
  const expense = await db.expense.findUniqueOrThrow({
    where: { id: row.expenseId },
    select: { submitterId: true, reimburseePersonId: true, vendorName: true, receiptDate: true },
  });
  const [{ submitterId, reimburseePersonId }] = await withLiveParties([expense]);
  const notice: OutcomeNotice = {
    receiptId: row.expenseId,
    outcome: row.event as OutcomeNotice["outcome"],
    uploaderPersonId: submitterId,
    reimburseePersonId,
    retailer: expense.vendorName,
    receiptDate: expense.receiptDate,
  };
  const separateReimbursee = reimburseePersonId !== null && reimburseePersonId !== submitterId;
  const copies: Recipient[] = [];
  if (!row.uploaderSentAt) copies.push("uploader");
  if (separateReimbursee && !row.reimburseeSentAt) copies.push("reimbursee");
  return { notice, copies };
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Leaves a notice stuck with the failure's text, timed by its first failure. */
async function markStuck(id: number, err: unknown): Promise<void> {
  await db.expenseOutcomeNotice.updateMany({ where: { id, firstFailedAt: null }, data: { firstFailedAt: new Date() } });
  await db.expenseOutcomeNotice.update({ where: { id }, data: { failureReason: `Not handed to the email outbox: ${errorText(err)}` } });
}

/** Hands each row's copies to the outbox and marks the row done; a row that fails is left stuck. */
async function handOver(out: OutcomeMail, ids: number[], counts: Counts): Promise<void> {
  for (const id of ids) {
    try {
      const { notice, copies } = await noticeOf(id);
      for (const to of copies) await out.post(notice, to, outcomeKey(notice, to));
      await db.expenseOutcomeNotice.update({ where: { id }, data: { doneAt: new Date() } });
      counts.handedOver++;
    } catch (err) {
      console.error(`[expense] outcome notice ${id} not handed to the outbox; it is stuck until a person retries it:`, err);
      counts.failed++;
      await markStuck(id, err).catch((e: unknown) => console.error(`[expense] outcome notice ${id} not marked stuck:`, e));
    }
  }
}

/** Best effort, right after the transition commits: hands over what the given expenses owe. Never throws. */
export async function sendOutcomeNotices(expenseIds: string[]): Promise<void> {
  if (expenseIds.length === 0) return;
  try {
    const out = getExpenseRuntime().outcomeMail;
    if (!out) return;
    const owed = await db.expenseOutcomeNotice.findMany({ where: { expenseId: { in: expenseIds }, ...OWED }, select: { id: true }, orderBy: { id: "asc" } });
    await handOver(out, owed.map((r) => r.id), { handedOver: 0, failed: 0 });
  } catch (err) {
    console.error("[expense] outcome notices not handed over; the sweep hands them over:", err);
  }
}

/** The daily hand-over of every notice never tried, oldest first. Does nothing while the host's mail out is unbound. */
export async function sweepOutcomeNotices(): Promise<Counts> {
  const counts = { handedOver: 0, failed: 0 };
  const out = getExpenseRuntime().outcomeMail;
  if (!out) return counts;
  const orgId = await getOrgId();
  const owed = await db.expenseOutcomeNotice.findMany({ where: { orgId, ...OWED }, select: { id: true }, orderBy: { id: "asc" }, take: OUTCOME_CAP });
  await handOver(out, owed.map((r) => r.id), counts);
  return counts;
}

/**
 * Hands one stuck notice's copies over once, for a person's Retry. One not stuck answers 404, an
 * unbound mail out 503, and a hand-over that fails again 409, leaving the notice stuck.
 */
export async function retryOutcomeNotice(id: number): Promise<void> {
  const orgId = await getOrgId();
  if (!Number.isSafeInteger(id) || !(await db.expenseOutcomeNotice.findFirst({ where: { id, orgId, ...STUCK_NOTICE }, select: { id: true } }))) {
    throw new ServiceError(404, "No stuck outcome email with this id");
  }
  const out = getExpenseRuntime().outcomeMail;
  if (!out) throw new ServiceError(503, "Outcome emails are not set up");
  const counts = { handedOver: 0, failed: 0 };
  await handOver(out, [id], counts);
  if (counts.handedOver === 0) throw new ServiceError(409, HAND_OVER_FAILED_AGAIN);
}
