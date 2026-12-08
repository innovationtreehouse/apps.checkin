import { STATE_LABELS } from "./expense-constants";
import type { LineHold, OutboxHold } from "./signoff-facts";

/** An expense's state label, as the list and detail routes send it. */
export interface ExpenseWaitingOn {
  expenseId: string;
  label: string;
}

/** Line-hold labels in signing order: a held qb_pending expense shows its first open hold; an unheld one reads "Ready to post". */
const HOLD_LABELS: [LineHold, string][] = [
  ["SUBMITTER", "Awaiting submitter confirmation"],
  ["TREASURER", "Awaiting Treasurer signature"],
  ["BOARD", "Awaiting Board signature"],
  ["BOARD_APPROVAL", "Awaiting Board approval"],
];

/**
 * The expense's state label. A qb_pending expense the outbox holds back names what it waits on:
 * an unknown reimbursee, then its lines' unsigned holds, then tax awaiting finance. With nothing
 * holding it, qb_pending reads "Ready to post": nobody needs to act.
 */
export function waitingOnLabel(state: string, hold: OutboxHold | undefined): string {
  if (state === "qb_pending" && hold) {
    if (hold.reimburseeUnknown) return "Reimbursee not found";
    const line = HOLD_LABELS.find(([h]) => hold.lines.includes(h));
    if (line) return line[1];
    if (hold.taxWaits) return "Awaiting tax approval";
  }
  return STATE_LABELS[state] ?? state;
}
