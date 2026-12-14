import { db } from "../db";
import { OUTBOX_HOLD_FIELDS, outboxHolds } from "../lib/signoff-facts";
import { waitingOnLabel, type ExpenseWaitingOn } from "../lib/waiting-on";

/** Each expense's state label, read for all of them together; a held qb_pending one names what holds it. */
export async function waitingOnLabels(rows: readonly { id: string; state: string }[]): Promise<ExpenseWaitingOn[]> {
  const pendingIds = rows.filter((r) => r.state === "qb_pending").map((r) => r.id);
  const pending = pendingIds.length === 0 ? [] : await db.expense.findMany({ where: { id: { in: pendingIds } }, select: OUTBOX_HOLD_FIELDS });
  const holds = await outboxHolds(db, pending, { readOnly: true });
  return rows.map((r) => ({ expenseId: r.id, label: waitingOnLabel(r.state, holds.get(r.id)) }));
}
