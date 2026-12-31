import { apply, type Applied } from "@checkin/lifecycle";
import { db } from "../db";
import type { ReceivedReceipt, ReceivedReceiptLineStatusRow, ReceivedReceiptState } from "../db/schema";
import type { Actor } from "../runtime";
import { areAllLinesResolved, canMove, receivedReceiptMachine, type MoveActor, type MoveAudit } from "../workflows/received-receipt.machine";
import { executePushAndSettle } from "./apply-receipt";
import { storedQuantities } from "./parse-receipt";

/**
 * Moves the receipt to `applying` if every line is settled; otherwise moves nothing and returns
 * the lines it read. The lines stay locked from the check to the move, so no line write lands
 * between them, and a write that waited finds the receipt out of review.
 */
export async function sendIfSettled(
  received: Pick<ReceivedReceipt, "id" | "orgId" | "receiptJson">,
  actor: MoveActor,
  eventType: "auto_proceed_triggered" | "receipt_proceeded",
): Promise<{ unsettled: ReceivedReceiptLineStatusRow[] } | { unsettled: null; move: Applied<ReceivedReceiptState> }> {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM received_receipt_line_statuses WHERE received_receipt_id = ${received.id} ORDER BY id FOR UPDATE`;
    // A separate read after the lock, so it sees what a writer that held the lock committed.
    const lineStatuses = await tx.receivedReceiptLineStatus.findMany({ where: { receivedReceiptId: received.id } });
    if (!areAllLinesResolved(lineStatuses, storedQuantities(received.receiptJson))) return { unsettled: lineStatuses };

    // Compare-and-set: of concurrent sends, only one moves the receipt.
    const move = await apply(tx, receivedReceiptMachine, { id: received.id, orgId: received.orgId }, "proceed", {
      actor,
      with: { matchingPendingSince: null },
      record: (): MoveAudit => ({ orgId: received.orgId, eventType }),
    });
    return { unsettled: null, move };
  });
}

/** Sends the receipt to apply once every line is settled. A null actor is the system, such as a catalog remap. */
export async function tryAutoProceedApply(
  receiptId: number,
  received: Pick<ReceivedReceipt, "id" | "orgId" | "state" | "receiptJson">,
  actor: Actor | null,
): Promise<void> {
  if (!canMove(received.state, "proceed")) return;

  const by = { actorUserId: actor?.id ?? null, actorUsername: actor?.name ?? null };
  const sent = await sendIfSettled(received, by, "auto_proceed_triggered");
  if (sent.unsettled || !sent.move.applied || !sent.move.moved) return;

  await executePushAndSettle(receiptId, received, actor?.id ?? null, actor?.name ?? null);
}
