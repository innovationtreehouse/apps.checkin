// Counts for the host's receipt flow status page: raw org-wide totals, not a viewer's queue.
import { db } from "../db";
import { STATE_LABELS } from "../lib/expense-constants";
import { holdsOutbox, OUTBOX_HOLD_FIELDS, outboxHolds } from "../lib/signoff-facts";
import { getOrgId } from "../runtime";
import { EXPENSE_STATES as MACHINE_STATES } from "../workflows/expense.machine";

export interface ExpenseStateCount {
  state: string;
  label: string;
  count: number;
}

/** Every state the expense machine defines, in its order. */
export const EXPENSE_STATES: readonly string[] = MACHINE_STATES;

/** The row that splits held qb_pending expenses, which a person must act on, from those ready to post. */
export const AWAITING_SIGNOFF = { state: "awaiting_signoff", label: "Awaiting sign-off" } as const;

/**
 * One count per machine state, zeros included, then any stored state the machine does not define.
 * `heldPending` of the qb_pending expenses count under Awaiting sign-off, just before qb_pending.
 */
export function tallyExpenseStates(rows: readonly { state: string; _count: { _all: number } }[], heldPending = 0): ExpenseStateCount[] {
  const counts = new Map(rows.map((r) => [r.state, r._count._all]));
  const unknown = [...counts.keys()].filter((s) => !EXPENSE_STATES.includes(s));
  return [...EXPENSE_STATES, ...unknown].flatMap((state) => {
    const count = counts.get(state) ?? 0;
    const row = { state, label: STATE_LABELS[state] ?? state, count };
    return state === "qb_pending" ? [{ ...AWAITING_SIGNOFF, count: heldPending }, { ...row, count: count - heldPending }] : [row];
  });
}

/** How many of the org's expenses sit in each state, with qb_pending split by whether the outbox holds it. */
export async function expenseStateCounts(): Promise<ExpenseStateCount[]> {
  const orgId = await getOrgId();
  const [rows, pending] = await Promise.all([
    db.expense.groupBy({ by: ["stage"], where: { orgId }, _count: { _all: true } }),
    db.expense.findMany({ where: { orgId, stage: "qb_pending" }, select: OUTBOX_HOLD_FIELDS }),
  ]);
  const holds = await outboxHolds(db, pending, { readOnly: true });
  return tallyExpenseStates(rows.map((r) => ({ state: r.stage, _count: r._count })), [...holds.values()].filter(holdsOutbox).length);
}
