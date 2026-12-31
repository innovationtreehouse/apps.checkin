import type { Expense } from "../../db/schema";
import { ExpenseQbMatchState, type ExpenseQbTxnEntity } from "../../generated/prisma/enums";

/**
 * The flag text for a QuickBooks entry that carries the expense's key but is not linked to it, or
 * null when the expense is mid-post or already holds the entry.
 */
export function strayDetail(
  current: Pick<Expense, "qbMatchState" | "qbTxnEntity" | "qbTxnId">,
  entity: ExpenseQbTxnEntity,
  entryId: string,
): string | null {
  if (current.qbMatchState === ExpenseQbMatchState.POSTING) return null;
  if (current.qbTxnEntity === entity && current.qbTxnId === entryId) return null;
  // A skipped expense takes no link, and finance may have skipped it because this entry is its booking.
  const answer = current.qbMatchState === ExpenseQbMatchState.SKIPPED ? "void it, or leave it if it is the real entry" : "void it or link it";
  return `QuickBooks ${entity} ${entryId} carries this expense's key but is not linked to it; ${answer}`;
}
