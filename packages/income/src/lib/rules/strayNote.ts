import type { PayoutReconciliation } from "../../generated/prisma/client";
import { RECON_RESOLUTION } from "./reconciliation";

/**
 * The queue note for a deposit that carries the payout's key but is not linked to it, or null when
 * the payout holds the deposit, a post has it claimed, or its note already names the deposit.
 */
export function strayNote(
  row: Pick<PayoutReconciliation, "depositId" | "qbNote" | "resolution">,
  entryId: string,
  claimed: boolean,
): string | null {
  const stray = `app entry ${entryId} is not linked`;
  if (row.depositId === entryId || claimed || row.qbNote?.includes(stray)) return null;
  return row.resolution === RECON_RESOLUTION.DISMISSED
    ? `${stray} and was found after this payout was skipped; void it in QuickBooks, or clear this note to leave it there`
    : `${stray}; void or link it`;
}
