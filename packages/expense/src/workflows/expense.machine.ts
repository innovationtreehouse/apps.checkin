/**
 * The expense machine on `@checkin/lifecycle`'s engine. `apply` moves an expense by one of these
 * events, scoped to its organisation, and compare-and-sets its `state`, the enum column `stage`.
 * The three choices made from facts are the routers in `expense.routing.ts`.
 */
import type * as lifecycle from "@checkin/lifecycle";
import type { Equal, Expect } from "@checkin/lifecycle";
import type { $Enums, Prisma } from "../generated/prisma/client";
import type { Tx } from "../db";
import type { ExpenseState } from "../db/schema";
import type { AuditEntry, ExpenseAuditAction } from "../lib/audit";
import type { Actor } from "../lib/workflow-engine";

/** An expense move's audit row, as its caller words it. */
export interface StateAudit {
  action: ExpenseAuditAction;
  valueBefore: string;
  valueAfter: string;
  lineItemId: number | null;
  notes: string | null;
}

/** The expense client as the engine sees it. An expense's moves word their own audit rows. */
export type ExpenseEngine = { typeMap: Prisma.TypeMap; tx: Tx; actor: Actor; audit: never; record: StateAudit };

/** Every state, in the machine's order. */
export const EXPENSE_STATES = [
  "pending",
  "assign_ownership",
  "owner_approval",
  "capital_review",
  "set_depreciation_cycle",
  "qb_pending",
  "qb_on_hold",
  "qb_error",
  "qb_complete",
  "qb_skipped",
  "rejected",
] as const satisfies readonly ExpenseState[];

export type _StatesAreTheEnum = Expect<Equal<(typeof EXPENSE_STATES)[number], $Enums.ExpenseState>>;
export type _StatesAreTheSharedType = Expect<Equal<(typeof EXPENSE_STATES)[number], ExpenseState>>;

/** The final states: an expense never leaves them. */
export const FINAL_STATES = ["qb_complete", "qb_skipped", "rejected"] as const satisfies readonly ExpenseState[];

const isExpenseMove = (event: string): event is ExpenseMove => event in declaration.events;

/** Writes a move's audit row: the caller's wording, or the event and the states it left and entered. */
async function writeExpenseAudit(tx: Tx, move: lifecycle.Move<ExpenseEngine>): Promise<void> {
  if (typeof move.entity !== "string") throw new Error(`An expense is keyed by its string id, not ${move.entity}.`);
  let entry: Omit<AuditEntry, "expenseId" | "fieldChanged"> | undefined = move.record;
  if (!entry) {
    if (!isExpenseMove(move.event)) throw new Error(`The expense machine has no event "${move.event}".`);
    entry = { action: move.event, valueBefore: move.from, valueAfter: move.to, lineItemId: null, notes: null };
  }
  await tx.expenseAuditLog.create({
    data: { expenseId: move.entity, userId: move.actor.userId, username: move.actor.username ?? null, changedAt: new Date(), fieldChanged: "state", ...entry },
  });
}

const declaration = {
  model: "Expense",
  column: "state",
  key: ["id"],
  scope: "orgId",
  states: EXPENSE_STATES,
  create: { to: "pending", actor: "submitter" },
  events: {
    // FLOW_STARTED's destinations; the router picks one.
    startOwnerApproval:   { from: ["pending"], to: "owner_approval", actor: "system" },
    startAssignOwnership: { from: ["pending"], to: "assign_ownership", actor: "system" },
    ownersAssigned:       { from: ["assign_ownership"], to: "owner_approval", actor: "finance" },

    // ALL_APPROVALS_TERMINAL's destinations.
    rejectByOwners:       { from: ["owner_approval"], to: "rejected", actor: "system" },
    openCapitalReview:    { from: ["owner_approval"], to: "capital_review", actor: "system" },
    approveToQb:          { from: ["owner_approval"], to: "qb_pending", actor: "system" },

    // CAPITAL_REVIEW_SUBMITTED's destinations.
    designateCapital:     { from: ["capital_review"], to: "set_depreciation_cycle", actor: "finance" },
    clearCapitalReview:   { from: ["capital_review"], to: "qb_pending", actor: "finance" },
    setDepreciation:      { from: ["set_depreciation_cycle"], to: "qb_pending", actor: "finance" },

    holdsCreated:         { from: ["qb_pending"], to: "qb_on_hold", actor: "system" },
    holdsResolved:        { from: ["qb_on_hold"], to: "qb_pending", actor: "system" },
    qbComplete:           { from: ["qb_pending"], to: "qb_complete", actor: "system" },
    // Historical backfill: already booked in QuickBooks, so the post is skipped.
    qbSkipped:            { from: ["qb_pending"], to: "qb_skipped", actor: "system" },
    qbError:              { from: ["qb_pending", "qb_on_hold"], to: "qb_error", actor: "system" },
    resubmit:             { from: ["qb_error"], to: "qb_pending", actor: "finance" },
    // Finance matched or skipped an expense that could not be prepared, so nothing is left to post.
    settleByFinance:      { from: ["qb_error"], to: "qb_complete", actor: "finance" },
    // A line's approval reopened after owner approval; capital review never goes back.
    reopenApproval:       { from: ["qb_pending", "qb_on_hold", "qb_error"], to: "owner_approval", actor: "approver" },
  },
} as const;

export type ExpenseMove = keyof typeof declaration.events;

export const expenseMachine: lifecycle.Machine<ExpenseEngine, "Expense", ExpenseState, ExpenseMove, never, "state", "id", "orgId"> = {
  ...declaration,
  audit: writeExpenseAudit,
};

/** The expense's state, read from a stored value; null for a value the machine does not name. */
export function expenseState(value: string): ExpenseState | null {
  return EXPENSE_STATES.find((state) => state === value) ?? null;
}
