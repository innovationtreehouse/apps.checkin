// Emails telling a receipt's uploader, and the person reimbursed when that is someone else, what
// became of it. Each is owed in the transaction that makes the outcome and handed to the host's
// email outbox right after it commits; the daily sweep hands over any never tried. A hand-over that
// fails leaves the notice stuck on the Problems list until a person retries it. Each copy's outbox
// key is fixed, so a second hand-over writes nothing, and a send that fails is the outbox's stuck
// item. The host decides whether a copy reaches anyone.
//
// The same table owes the person reimbursed two emails while they have not confirmed: one when the
// wait starts, one when it has lasted a week. Each row names its wait, so a wait owes each once, and
// a row whose wait is over is closed with nothing sent.
import { ServiceError } from "@checkin/component-kit";
import { db, type Tx } from "../db";
import type { OutcomeMail, OutcomeNotice } from "../contract";
import type { ReceiptAuditAction } from "../lib/auditActions";
import { confirmationWaits, type ConfirmationWait } from "../lib/confirmationWaits";
import { withLivePeople } from "../lib/livePeople";
import type { Actor, ReceiptRow } from "../repositories/receipt";
import { getOrgId, outcomeMail, ports } from "../runtime";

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

/** Why this receipt's outcome email could not be handed over, when it is stuck; null otherwise. */
export async function stuckNoticeReason(receiptId: string): Promise<{ failureReason: string | null } | null> {
  return db.receiptOutcomeNotice.findFirst({ where: { orgId: await getOrgId(), receiptId, ...STUCK_NOTICE }, select: { failureReason: true } });
}

type Recipient = "uploader" | "reimbursee";
type Counts = { handedOver: number; failed: number };

/** The outbox key of one copy of one notice, by the notice's stored event. */
export const outcomeKey = (receiptId: string, event: string, to: Recipient): string => `receipt-outcome-${receiptId}-${event}-${to}`;

/** Records the outcome's email as owed, inside the transition's transaction; a replay records nothing more. */
export async function oweOutcomeNotice(tx: Tx, orgId: string, receiptId: string, outcome: OutcomeNotice["outcome"]): Promise<void> {
  await tx.receiptOutcomeNotice.createMany({ data: [{ orgId, receiptId, event: outcome }], skipDuplicates: true });
}

/**
 * Records the email asking the person reimbursed to confirm, inside the move of `row` into submitter
 * review. Someone who uploaded their own receipt is asked only when a change by somebody else sends
 * it back to them; otherwise they are already confirming it.
 */
export async function oweConfirmationRequest(tx: Tx, row: ReceiptRow, actor: Actor | null): Promise<void> {
  if (!row.needsReimbursement || row.reimburseePersonId === null) return;
  if (row.reimburseePersonId === row.uploadedByUserId) {
    if (row.reviewedAt || actor?.id === row.uploadedByUserId) return;
    if ((await tx.receiptAuditLog.count({ where: { receiptId: row.id, action: "submitter_confirmation_voided" satisfies ReceiptAuditAction } })) === 0) return;
  }
  const [wait] = await confirmationWaits(tx, row.orgId, row.id);
  if (wait) await tx.receiptOutcomeNotice.createMany({ data: [{ orgId: row.orgId, receiptId: row.id, event: confirmationEvent("confirmation_requested", wait) }], skipDuplicates: true });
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
    db.receiptOutcomeNotice.findMany({ where: { orgId, receiptId: { in: due.map((wait) => wait.receiptId) }, event: { startsWith: "confirmation_reminder:" } }, select: { receiptId: true, event: true } }),
    ports().reimbursees.withoutAccount([...new Set(due.map((wait) => wait.personId))]),
  ]);
  const has = new Set(reminded.map((r) => `${r.receiptId} ${r.event}`));
  const data = due
    .filter((wait) => !withoutAccount.includes(wait.personId))
    .map((wait) => ({ orgId, receiptId: wait.receiptId, event: confirmationEvent("confirmation_reminder", wait) }))
    .filter((notice) => !has.has(`${notice.receiptId} ${notice.event}`))
    .slice(0, OUTCOME_CAP);
  if (data.length === 0) return [];
  return (await db.receiptOutcomeNotice.createManyAndReturn({ data, skipDuplicates: true, select: { id: true } })).map((r) => r.id);
}

/** The notice and the copies it still owes; a copy stamped sent went out before the outbox and is never handed over. A confirmation email is owed only while its own wait lasts. */
async function noticeOf(id: number): Promise<{ notice: OutcomeNotice; event: string; copies: Recipient[] }> {
  const row = await db.receiptOutcomeNotice.findUniqueOrThrow({ where: { id } });
  const confirmation = CONFIRMATION_OUTCOMES.find((outcome) => row.event.startsWith(`${outcome}:`));
  const [receipt] = await withLivePeople([
    await db.receipt.findUniqueOrThrow({
      where: { id: row.receiptId },
      select: { uploadedByUserId: true, reimburseePersonId: true, details: { select: { retailer: true, receiptDate: true } } },
    }),
  ]);
  const notice: OutcomeNotice = {
    receiptId: row.receiptId,
    outcome: (confirmation ?? row.event) as OutcomeNotice["outcome"],
    uploaderPersonId: receipt.uploadedByUserId,
    reimburseePersonId: receipt.reimburseePersonId,
    retailer: receipt.details?.retailer ?? null,
    receiptDate: receipt.details?.receiptDate ?? null,
  };
  if (confirmation) {
    const [wait] = await confirmationWaits(db, row.orgId, row.receiptId);
    const waiting = wait !== undefined && confirmationEvent(confirmation, wait) === row.event;
    if (wait?.ownUpload) notice.confirmsOnReceipt = true;
    return { notice, event: row.event, copies: waiting ? ["reimbursee"] : [] };
  }
  const separateReimbursee = receipt.reimburseePersonId !== null && receipt.reimburseePersonId !== receipt.uploadedByUserId;
  const copies: Recipient[] = [];
  if (!row.uploaderSentAt) copies.push("uploader");
  if (separateReimbursee && !row.reimburseeSentAt) copies.push("reimbursee");
  return { notice, event: row.event, copies };
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Leaves a notice stuck with the failure's text, timed by its first failure. */
async function markStuck(id: number, err: unknown): Promise<void> {
  await db.receiptOutcomeNotice.updateMany({ where: { id, firstFailedAt: null }, data: { firstFailedAt: new Date() } });
  await db.receiptOutcomeNotice.update({ where: { id }, data: { failureReason: `Not handed to the email outbox: ${errorText(err)}` } });
}

/** Hands each row's copies to the outbox and marks the row done; a row that fails is left stuck. */
async function handOver(out: OutcomeMail, ids: number[], counts: Counts): Promise<void> {
  for (const id of ids) {
    try {
      const { notice, event, copies } = await noticeOf(id);
      for (const to of copies) await out.post(notice, to, outcomeKey(notice.receiptId, event, to));
      await db.receiptOutcomeNotice.update({ where: { id }, data: { doneAt: new Date() } });
      counts.handedOver++;
    } catch (err) {
      console.error(`[receipt] outcome notice ${id} not handed to the outbox; it is stuck until a person retries it:`, err);
      counts.failed++;
      await markStuck(id, err).catch((e: unknown) => console.error(`[receipt] outcome notice ${id} not marked stuck:`, e));
    }
  }
}

/** Best effort, right after the transition commits: hands over what the given receipts owe. Never throws. */
export async function sendOutcomeNotices(receiptIds: string[]): Promise<void> {
  const out = outcomeMail();
  if (!out || receiptIds.length === 0) return;
  try {
    const owed = await db.receiptOutcomeNotice.findMany({ where: { receiptId: { in: receiptIds }, ...OWED }, select: { id: true }, orderBy: { id: "asc" } });
    await handOver(out, owed.map((r) => r.id), { handedOver: 0, failed: 0 });
  } catch (err) {
    console.error("[receipt] outcome notices not handed over; the sweep hands them over:", err);
  }
}

/**
 * The daily hand-over of every notice never tried, oldest first, then of the reminders now due. Does
 * nothing while the host's mail out is unbound.
 */
export async function sweepOutcomeNotices(): Promise<Counts> {
  const counts = { handedOver: 0, failed: 0 };
  const out = outcomeMail();
  if (!out) return counts;
  const orgId = await getOrgId();
  const owed = await db.receiptOutcomeNotice.findMany({ where: { orgId, ...OWED }, select: { id: true }, orderBy: { id: "asc" }, take: OUTCOME_CAP });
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
  if (!Number.isSafeInteger(id) || !(await db.receiptOutcomeNotice.findFirst({ where: { id, orgId, ...STUCK_NOTICE }, select: { id: true } }))) {
    throw new ServiceError(404, "No stuck outcome email with this id");
  }
  const out = outcomeMail();
  if (!out) throw new ServiceError(503, "Outcome emails are not set up");
  const counts = { handedOver: 0, failed: 0 };
  await handOver(out, [id], counts);
  if (counts.handedOver === 0) throw new ServiceError(409, HAND_OVER_FAILED_AGAIN);
}
