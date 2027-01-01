// Emails telling a receipt's uploader, and the person reimbursed when that is someone else, how its
// expense ended. Each is owed in the transition into the final state and handed to the host's email
// outbox right after it commits; the daily sweep hands over any never tried. A hand-over that fails
// leaves the notice stuck on the Problems list until a person retries it. Each copy's outbox key is
// fixed, so a second hand-over writes nothing, and a send that fails is the outbox's stuck item. The
// host decides whether a copy reaches anyone.
//
// The same table owes the person reimbursed two emails while they have not confirmed: one when the
// wait starts, one when it has lasted a week. Each row names its wait, so a wait owes each once, and
// a row whose wait is over is closed with nothing sent.
import { ServiceError } from "@checkin/component-kit";
import { db, type Db, type Tx as ExpenseTx } from "../db";
import type { OutcomeMail, OutcomeNotice } from "../contract";
import { getExpenseRuntime, getOrgId } from "../runtime";
import { confirmationWaits, type ConfirmationWait } from "./confirmationWaits";
import { withLiveParties } from "./livePeople";

/** Notices handed over per sweep; the rest wait for the next run. */
export const OUTCOME_CAP = 50;

/** How long a wait lasts before its reminder. */
export const REMIND_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

const CONFIRMATION_OUTCOMES = ["confirmation_requested", "confirmation_reminder"] as const;
type ConfirmationOutcome = (typeof CONFIRMATION_OUTCOMES)[number];

/** The stored event of a confirmation email: its outcome and the wait it is about. */
const confirmationEvent = (outcome: ConfirmationOutcome, wait: Pick<ConfirmationWait, "key">): string => `${outcome}:${wait.key}`;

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

/** The outbox key of one copy of one notice, by the notice's stored event. */
export const outcomeKey = (expenseId: string, event: string, to: Recipient): string => `expense-outcome-${expenseId}-${event}-${to}`;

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

/** Records the email asking the person reimbursed to confirm, when the expense waits for them, inside the change that starts the wait. */
export async function oweConfirmationRequest(tx: Db, orgId: string, expenseId: string): Promise<void> {
  const [wait] = await confirmationWaits(tx, orgId, expenseId);
  if (wait) await tx.expenseOutcomeNotice.createMany({ data: [{ orgId, expenseId, event: confirmationEvent("confirmation_requested", wait) }], skipDuplicates: true });
}

/**
 * Records the reminder of each wait that has lasted a week and has none, longest wait first and at
 * most OUTCOME_CAP a run; returns the notices to hand over. Someone with no account can't confirm, so
 * they are owed none.
 */
async function oweConfirmationReminders(orgId: string): Promise<number[]> {
  const weekAgo = Date.now() - REMIND_AFTER_MS;
  const due = (await confirmationWaits(db, orgId)).filter((wait) => wait.since.getTime() <= weekAgo);
  if (due.length === 0) return [];
  const [reminded, withoutAccount] = await Promise.all([
    db.expenseOutcomeNotice.findMany({ where: { orgId, expenseId: { in: due.map((wait) => wait.expenseId) }, event: { startsWith: "confirmation_reminder:" } }, select: { expenseId: true, event: true } }),
    getExpenseRuntime().signoff.withoutAccount([...new Set(due.map((wait) => wait.personId))]),
  ]);
  const has = new Set(reminded.map((r) => `${r.expenseId} ${r.event}`));
  const data = due
    .filter((wait) => !withoutAccount.includes(wait.personId))
    .map((wait) => ({ orgId, expenseId: wait.expenseId, event: confirmationEvent("confirmation_reminder", wait) }))
    .filter((notice) => !has.has(`${notice.expenseId} ${notice.event}`))
    .slice(0, OUTCOME_CAP);
  if (data.length === 0) return [];
  return (await db.expenseOutcomeNotice.createManyAndReturn({ data, skipDuplicates: true, select: { id: true } })).map((r) => r.id);
}

/** The notice and the copies it still owes; a copy stamped sent went out before the outbox and is never handed over. A confirmation email is owed only while its own wait lasts. */
async function noticeOf(id: number): Promise<{ notice: OutcomeNotice; event: string; copies: Recipient[] }> {
  const row = await db.expenseOutcomeNotice.findUniqueOrThrow({ where: { id } });
  const confirmation = CONFIRMATION_OUTCOMES.find((outcome) => row.event.startsWith(`${outcome}:`));
  const expense = await db.expense.findUniqueOrThrow({
    where: { id: row.expenseId },
    select: { submitterId: true, reimburseePersonId: true, vendorName: true, receiptDate: true },
  });
  const [{ submitterId, reimburseePersonId }] = await withLiveParties([expense]);
  const notice: OutcomeNotice = {
    receiptId: row.expenseId,
    outcome: (confirmation ?? row.event) as OutcomeNotice["outcome"],
    uploaderPersonId: submitterId,
    reimburseePersonId,
    retailer: expense.vendorName,
    receiptDate: expense.receiptDate,
  };
  if (confirmation) {
    const [wait] = await confirmationWaits(db, row.orgId, row.expenseId);
    const waiting = wait !== undefined && confirmationEvent(confirmation, wait) === row.event;
    return { notice, event: row.event, copies: waiting ? ["reimbursee"] : [] };
  }
  const separateReimbursee = reimburseePersonId !== null && reimburseePersonId !== submitterId;
  const copies: Recipient[] = [];
  if (!row.uploaderSentAt) copies.push("uploader");
  if (separateReimbursee && !row.reimburseeSentAt) copies.push("reimbursee");
  return { notice, event: row.event, copies };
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
      const { notice, event, copies } = await noticeOf(id);
      for (const to of copies) await out.post(notice, to, outcomeKey(notice.receiptId, event, to));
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

/**
 * The daily hand-over of every notice never tried, oldest first, then of the reminders now due. Does
 * nothing while the host's mail out is unbound.
 */
export async function sweepOutcomeNotices(): Promise<Counts> {
  const counts = { handedOver: 0, failed: 0 };
  const out = getExpenseRuntime().outcomeMail;
  if (!out) return counts;
  const orgId = await getOrgId();
  const owed = await db.expenseOutcomeNotice.findMany({ where: { orgId, ...OWED }, select: { id: true }, orderBy: { id: "asc" }, take: OUTCOME_CAP });
  await handOver(out, owed.map((r) => r.id), counts);
  await handOver(out, await oweConfirmationReminders(orgId), counts);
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
