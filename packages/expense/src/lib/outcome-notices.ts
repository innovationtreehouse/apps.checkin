// Emails telling a receipt's uploader, and the person reimbursed when that is someone else, how its
// expense ended. Each is owed in the transition into the final state and handed to the host's email
// outbox right after it commits; the daily sweep hands over any still owed. Each copy's outbox key is
// fixed, so a second hand-over writes nothing, and a send that fails is the outbox's stuck item. The
// host decides whether a copy reaches anyone.
import { db } from "../db";
import type { OutcomeMail, OutcomeNotice } from "../contract";
import type { Prisma } from "../generated/prisma/client";
import { getExpenseRuntime, getOrgId } from "../runtime";
import { withLiveParties } from "./livePeople";

/** Notices handed over per sweep; the rest wait for the next run. */
export const OUTCOME_CAP = 50;

/** Owed and not yet handed over. A row with `claimedAt` or `firstFailedAt` set was tried outside the outbox and is never handed over. */
const OWED = { doneAt: null, claimedAt: null, firstFailedAt: null };

type Recipient = "uploader" | "reimbursee";
type Counts = { handedOver: number; failed: number };
type Tx = Pick<Prisma.TransactionClient, "expense" | "expenseOutcomeNotice">;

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
 * nothing more. A card charge's or a backfill's completion is recorded as owing nothing.
 */
export async function oweOutcomeNotice(tx: Tx, expenseId: string, state: string): Promise<void> {
  const outcome = OUTCOME_OF[state];
  if (!outcome) return;
  const expense = await tx.expense.findUniqueOrThrow({ where: { id: expenseId }, select: { orgId: true, needsReimbursement: true, backfill: true } });
  const owesNothing = outcome === "reimbursement_complete" && (!expense.needsReimbursement || expense.backfill);
  await tx.expenseOutcomeNotice.createMany({
    data: [{ orgId: expense.orgId, expenseId, event: outcome, doneAt: owesNothing ? new Date() : null }],
    skipDuplicates: true,
  });
}

/** The notice and the copies it owes. */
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
  return { notice, copies: separateReimbursee ? ["uploader", "reimbursee"] : ["uploader"] };
}

/** Hands each row's copies to the outbox and marks the row done; a row that fails stays owed for the next run. */
async function handOver(out: OutcomeMail, ids: number[], counts: Counts): Promise<void> {
  for (const id of ids) {
    try {
      const { notice, copies } = await noticeOf(id);
      for (const to of copies) await out.post(notice, to, outcomeKey(notice, to));
      await db.expenseOutcomeNotice.update({ where: { id }, data: { doneAt: new Date() } });
      counts.handedOver++;
    } catch (err) {
      console.error(`[expense] outcome notice ${id} not handed to the outbox; the next run hands it over:`, err);
      counts.failed++;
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

/** The daily hand-over of every notice still owed, oldest first. Does nothing while the host's mail out is unbound. */
export async function sweepOutcomeNotices(): Promise<Counts> {
  const counts = { handedOver: 0, failed: 0 };
  const out = getExpenseRuntime().outcomeMail;
  if (!out) return counts;
  const orgId = await getOrgId();
  const owed = await db.expenseOutcomeNotice.findMany({ where: { orgId, ...OWED }, select: { id: true }, orderBy: { id: "asc" }, take: OUTCOME_CAP });
  await handOver(out, owed.map((r) => r.id), counts);
  return counts;
}
