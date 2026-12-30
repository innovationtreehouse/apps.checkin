import { apply } from "@checkin/lifecycle";
import { db } from "../db";
import type { ReceivedReceipt } from "../db/schema";
import type { Actor } from "../runtime";
import { areAllLinesResolved, canMove, receivedReceiptMachine, type MoveAudit } from "../workflows/received-receipt.machine";
import { executePushAndSettle } from "./apply-receipt";
import { storedQuantities } from "./parse-receipt";

/** Sends the receipt to apply once every line is settled. A null actor is the system, such as a catalog remap. */
export async function tryAutoProceedApply(
  receiptId: number,
  received: Pick<ReceivedReceipt, "id" | "orgId" | "state" | "receiptJson">,
  actor: Actor | null,
): Promise<void> {
  if (!canMove(received.state, "proceed")) return;

  const lineStatuses = await db.receivedReceiptLineStatus.findMany({
    where: { receivedReceiptId: receiptId },
  });

  if (!areAllLinesResolved(lineStatuses, storedQuantities(received.receiptJson))) return;

  // Compare-and-set: of concurrent callers that saw the last line resolve, only one pushes.
  const sent = await apply(db, receivedReceiptMachine, { id: receiptId, orgId: received.orgId }, "proceed", {
    actor: { actorUserId: actor?.id ?? null, actorUsername: actor?.name ?? null },
    with: { matchingPendingSince: null },
    record: (): MoveAudit => ({ orgId: received.orgId, eventType: "auto_proceed_triggered" }),
  });
  if (!sent.applied || !sent.moved) return;

  await executePushAndSettle(receiptId, received, actor?.id ?? null, actor?.name ?? null);
}
