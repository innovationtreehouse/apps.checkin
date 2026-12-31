import type { ExpenseState } from "../../db/schema";
import { CLOSED_STATES } from "../signoff";

export interface Refusal {
  status: number;
  message: string;
}

/** `reimburseeUnknown` is `reimburseeUnknown(expense)`: also false on a card charge or a backfill. */
export interface ReimburseeState {
  needsReimbursement: boolean;
  backfill: boolean;
  state: ExpenseState;
  reimburseeUnknown: boolean;
}

/** Why the expense takes no reimbursee, or null. */
export function reimburseeStateRefusal(expense: ReimburseeState): Refusal | null {
  if (!expense.needsReimbursement) return { status: 400, message: "Expense is not a reimbursement" };
  if (expense.backfill) return { status: 400, message: "A backfilled expense is already booked; it takes no reimbursee" };
  return lockedReimburseeRefusal(expense);
}

/**
 * The checks run again under the expense lock. An expense that is no longer a reimbursement, or is
 * now a backfill, answers as one whose reimbursee is known.
 */
export function lockedReimburseeRefusal({ state, reimburseeUnknown }: Pick<ReimburseeState, "state" | "reimburseeUnknown">): Refusal | null {
  if (CLOSED_STATES.has(state)) return { status: 400, message: `Expense is ${state}` };
  if (!reimburseeUnknown) return { status: 409, message: "The reimbursee is already set and cannot be changed" };
  return null;
}

export interface SameNameRefusal {
  /** A match outside the caller's household is a known adult, so the caller can pick them. */
  canPick: boolean;
  /** A match outside the caller's household has no age on file. */
  ageMissing: boolean;
  /** A match is the caller or in their household. */
  inOwnHousehold: boolean;
}

/**
 * What to tell a caller adding a person whose name `matches` have, or null when nobody has it.
 * `ownHousehold` includes the caller. The directory leaves known children out of `matches`, so one
 * that is not an adult has no age on file.
 */
export function sameNameRefusal(matches: readonly { personId: number; isAdult: boolean }[], ownHousehold: ReadonlySet<number>): SameNameRefusal | null {
  if (matches.length === 0) return null;
  const others = matches.filter((p) => !ownHousehold.has(p.personId));
  return {
    canPick: others.some((p) => p.isAdult),
    ageMissing: others.some((p) => !p.isAdult),
    inOwnHousehold: others.length < matches.length,
  };
}
