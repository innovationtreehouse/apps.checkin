import { describeDb as gate } from "@checkin/pg-test-harness";
import { getPrisma } from "../../db";
import type { ReceivedReceiptState } from "../../db/schema";

export const describeDb = gate("WORKFLOW_MAPPING_DATABASE_URL");

/** The workflow-mapping client unsealed, for fixtures that put a receipt in a given state. */
export const unsealed = () => getPrisma();

/** Puts the receipt straight into `state`, as a fixture: outside tests only the machine moves one. */
export function placeIn(id: number, state: ReceivedReceiptState) {
  return unsealed().receivedReceipt.update({ where: { id }, data: { state } });
}
