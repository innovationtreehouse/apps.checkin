// How often the person behind a signed note has used one, for finance and the Board.
import type { Expense } from "../generated/prisma/client";
import { db } from "../db";
import { storedIdsFor } from "../lib/livePeople";

const MONTHS = 12;

/** Closed on finance's word that it should not be booked, so the note was never approved. */
const REFUSED = { qbMatchState: "SKIPPED", auditLog: { some: { action: "qb_skipped", valueAfter: "SKIPPED:not_to_book" } } };

/**
 * The other notes the same purchaser had approved in the last 12 months, by when they were
 * submitted; null while the purchaser is unknown. The purchaser is the person reimbursed, or the
 * uploader on a card charge.
 */
export async function earlierNotes(note: Pick<Expense, "id" | "orgId" | "needsReimbursement" | "submitterId" | "reimburseePersonId">, now = new Date()): Promise<{ count: number } | null> {
  const purchaser = note.needsReimbursement ? note.reimburseePersonId : note.submitterId;
  if (purchaser === null) return null;
  const ids = await storedIdsFor(purchaser);
  const since = new Date(now);
  since.setUTCMonth(since.getUTCMonth() - MONTHS);
  const count = await db.expense.count({
    where: {
      orgId: note.orgId,
      id: { not: note.id },
      noteInLieuOfReceipt: true,
      stage: "qb_complete",
      submittedAt: { gte: since },
      OR: [{ needsReimbursement: true, reimburseePersonId: { in: ids } }, { needsReimbursement: false, submitterId: { in: ids } }],
      NOT: REFUSED,
    },
  });
  return { count };
}
