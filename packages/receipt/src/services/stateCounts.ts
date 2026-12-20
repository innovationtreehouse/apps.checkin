// Counts for the host's receipt flow status page: raw org-wide totals, not a queue or a viewer's share.
import { db } from "../db";
import { STATE_LABELS } from "../lib/stateLabels";
import { getOrgId } from "../runtime";
import { RECEIPT_STATES as MACHINE_STATES } from "../workflows/receipt.machine";

export interface ReceiptStateCount {
  state: string;
  label: string;
  count: number;
}

/** Every state the receipt machine defines, in its order. */
export const RECEIPT_STATES: readonly string[] = MACHINE_STATES;

/** One count per machine state, zeros included, then any stored state the machine does not define. */
export function tallyReceiptStates(rows: readonly { state: string; _count: { _all: number } }[]): ReceiptStateCount[] {
  const counts = new Map(rows.map((r) => [r.state, r._count._all]));
  const unknown = [...counts.keys()].filter((s) => !RECEIPT_STATES.includes(s));
  return [...RECEIPT_STATES, ...unknown].map((state) => ({ state, label: STATE_LABELS[state] ?? state, count: counts.get(state) ?? 0 }));
}

/** How many of the org's receipts sit in each state, and how many finalized ones receiving has not yet received. */
export async function receiptStateCounts(): Promise<{ states: ReceiptStateCount[]; notDelivered: number }> {
  const orgId = await getOrgId();
  const [rows, notDelivered] = await Promise.all([
    db.receiptDetail.groupBy({ by: ["stage"], where: { orgId }, _count: { _all: true } }),
    db.receipt.count({ where: { orgId, pushedAt: null, details: { stage: "receipt_finalized" } } }),
  ]);
  return { states: tallyReceiptStates(rows.map((r) => ({ state: r.stage, _count: r._count }))), notDelivered };
}
