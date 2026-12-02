// Emails telling a receipt's uploader, and the person reimbursed when that is someone else, what
// became of it. Each is owed in the transaction that makes the outcome and handed to the host's
// email outbox right after it commits; the daily sweep hands over any still owed. Each copy's
// outbox key is fixed, so a second hand-over writes nothing, and a send that fails is the outbox's
// stuck item. The host decides whether a copy reaches anyone.
import { db } from "../db";
import type { OutcomeMail, OutcomeNotice } from "../contract";
import type { Prisma } from "../generated/prisma/client";
import { withLivePeople } from "../lib/livePeople";
import { getOrgId, outcomeMail } from "../runtime";

/** Notices handed over per sweep; the rest wait for the next run. */
export const OUTCOME_CAP = 50;

/** Owed and not yet handed over. A row with `claimedAt` or `firstFailedAt` set was tried outside the outbox and is never handed over. */
const OWED = { doneAt: null, claimedAt: null, firstFailedAt: null };

type Recipient = "uploader" | "reimbursee";
type Counts = { handedOver: number; failed: number };

/** The outbox key of one copy of one notice. */
export const outcomeKey = (notice: Pick<OutcomeNotice, "receiptId" | "outcome">, to: Recipient): string => `receipt-outcome-${notice.receiptId}-${notice.outcome}-${to}`;

/** Records the outcome's email as owed, inside the transition's transaction; a replay records nothing more. */
export async function oweOutcomeNotice(tx: Prisma.TransactionClient, orgId: string, receiptId: string, outcome: OutcomeNotice["outcome"]): Promise<void> {
  await tx.receiptOutcomeNotice.createMany({ data: [{ orgId, receiptId, event: outcome }], skipDuplicates: true });
}

/** The notice and the copies it owes. */
async function noticeOf(id: number): Promise<{ notice: OutcomeNotice; copies: Recipient[] }> {
  const row = await db.receiptOutcomeNotice.findUniqueOrThrow({ where: { id } });
  const [receipt] = await withLivePeople([
    await db.receipt.findUniqueOrThrow({
      where: { id: row.receiptId },
      select: { uploadedByUserId: true, reimburseePersonId: true, details: { select: { retailer: true, receiptDate: true } } },
    }),
  ]);
  const notice: OutcomeNotice = {
    receiptId: row.receiptId,
    outcome: row.event as OutcomeNotice["outcome"],
    uploaderPersonId: receipt.uploadedByUserId,
    reimburseePersonId: receipt.reimburseePersonId,
    retailer: receipt.details?.retailer ?? null,
    receiptDate: receipt.details?.receiptDate ?? null,
  };
  const separateReimbursee = receipt.reimburseePersonId !== null && receipt.reimburseePersonId !== receipt.uploadedByUserId;
  return { notice, copies: separateReimbursee ? ["uploader", "reimbursee"] : ["uploader"] };
}

/** Hands each row's copies to the outbox and marks the row done; a row that fails stays owed for the next run. */
async function handOver(out: OutcomeMail, ids: number[], counts: Counts): Promise<void> {
  for (const id of ids) {
    try {
      const { notice, copies } = await noticeOf(id);
      for (const to of copies) await out.post(notice, to, outcomeKey(notice, to));
      await db.receiptOutcomeNotice.update({ where: { id }, data: { doneAt: new Date() } });
      counts.handedOver++;
    } catch (err) {
      console.error(`[receipt] outcome notice ${id} not handed to the outbox; the next run hands it over:`, err);
      counts.failed++;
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

/** The daily hand-over of every notice still owed, oldest first. Does nothing while the host's mail out is unbound. */
export async function sweepOutcomeNotices(): Promise<Counts> {
  const counts = { handedOver: 0, failed: 0 };
  const out = outcomeMail();
  if (!out) return counts;
  const orgId = await getOrgId();
  const owed = await db.receiptOutcomeNotice.findMany({ where: { orgId, ...OWED }, select: { id: true }, orderBy: { id: "asc" }, take: OUTCOME_CAP });
  await handOver(out, owed.map((r) => r.id), counts);
  return counts;
}
