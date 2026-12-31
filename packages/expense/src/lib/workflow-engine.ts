import { apply } from "@checkin/lifecycle";
import type { Client, Db } from "../db";
import type { ExpenseState } from "../db/schema";
import { expenseMachine, type ExpenseMove } from "../workflows/expense.machine";
import { ServiceError } from "@checkin/component-kit";
import type { ExpenseAuditAction } from "./audit";
import { oweOutcomeNotice, owesOutcome, sendOutcomeNotices } from "./outcome-notices";

/** The expense left `currentState` before this transition committed: a concurrent call won. */
export class StaleStateError extends ServiceError {
  constructor(expenseId: string, expected: string) {
    super(409, `Expense ${expenseId} is no longer ${expected}; reload and retry`);
    this.name = "StaleStateError";
  }
}

/** A move the expense machine has no edge for from the state the expense was read in. */
export class ExpenseMoveRefusedError extends Error {
  constructor(state: string, event: string) {
    super(`An expense in state '${state}' cannot take '${event}'.`);
    this.name = "ExpenseMoveRefusedError";
  }
}

/** Swallows a lost transition race (the winner carries the flow on); null when lost. */
export function unlessRaceLost(err: unknown): null {
  if (err instanceof StaleStateError) return null;
  throw err;
}

export interface Actor {
  userId: number;
  username?: string | null;
}

export interface TransitionOptions {
  expenseId: string;
  orgId: string;
  /** The state the expense was read in; the move is refused unless it leaves from it, and lost if the expense moved since. */
  currentState: ExpenseState;
  event: ExpenseMove;
  actor: Actor;
  action: ExpenseAuditAction;
  auditLineItemId?: number | null;
  auditNotes?: string | null;
  /** Finance settled the expense as not to be booked, so its completion owes no email. */
  notToBook?: boolean;
}

export interface AdvanceWorkflowOptions extends TransitionOptions {
  db: Client;
}

/**
 * Moves the expense by `event` from `currentState` inside the caller's transaction, with its audit
 * row. Throws ExpenseMoveRefusedError, writing nothing, when the machine has no such move, and
 * StaleStateError when the expense has moved since it was read. Entering a final state that owes an
 * outcome email records it in the same transaction; the caller sends it after commit.
 */
export async function advanceWorkflowInTx(tx: Db, opts: TransitionOptions): Promise<string> {
  const { expenseId, orgId, currentState, event, actor, action, auditLineItemId = null, auditNotes = null, notToBook = false } = opts;
  const spec = expenseMachine.events[event];
  if (!spec.from.some((state) => state === currentState)) throw new ExpenseMoveRefusedError(currentState, event);

  const record = { action, valueBefore: currentState, valueAfter: spec.to, lineItemId: auditLineItemId, notes: auditNotes };
  const moved = await apply(tx, expenseMachine, { id: expenseId, orgId }, event, { actor, where: { state: currentState }, record: () => record });
  if (!moved.applied || !moved.moved) throw new StaleStateError(expenseId, currentState);
  await oweOutcomeNotice(tx, expenseId, spec.to, notToBook);
  return spec.to;
}

/**
 * Moves the expense in its own transaction.
 * Use advanceWorkflowInTx when the transition must be atomic with other writes.
 */
export async function advanceWorkflow(opts: AdvanceWorkflowOptions): Promise<string> {
  const { db, ...rest } = opts;
  const nextState = await db.$transaction((tx) => advanceWorkflowInTx(tx, rest));
  if (owesOutcome(nextState)) await sendOutcomeNotices([rest.expenseId]);
  return nextState;
}
