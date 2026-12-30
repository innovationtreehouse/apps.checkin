/** Scope and response helpers for the route factories. */
import type { Prisma } from "../generated/prisma/client";
import type { ExpensePrincipal } from "../contract";
import { getExpenseRuntime } from "../runtime";
import type { Expense } from "../db/schema";
import { callerId } from "../lib/caller";
import { withLiveParties } from "../lib/livePeople";

/**
 * Which rows a caller reads: FINANCE and the board read every row; anyone else reads only the
 * lines in buckets they approve, and the expenses containing them. An empty bucket set matches
 * nothing, never "no filter".
 */
export type ViewerScope = { all: true } | { all: false; buckets: number[] };

export async function viewerScope(principal: ExpensePrincipal): Promise<ViewerScope> {
  if (principal.isFinance || principal.isBoard) return { all: true };
  return { all: false, buckets: await getExpenseRuntime().signoff.bucketsApprovedBy(callerId(principal)) };
}

export function scopedExpenses(orgId: string, scope: ViewerScope): Prisma.ExpenseWhereInput {
  return scope.all ? { orgId } : { orgId, approvals: { some: { budgetOwnerId: { in: scope.buckets } } } };
}

export function scopedLines(scope: ViewerScope): Prisma.ExpenseLineItemWhereInput {
  return scope.all ? {} : { approvals: { some: { budgetOwnerId: { in: scope.buckets } } } };
}

export function scopedApprovals(scope: ViewerScope): Prisma.LineItemOwnerApprovalWhereInput {
  return scope.all ? {} : { budgetOwnerId: { in: scope.buckets } };
}

type StoredExpense = Pick<Expense, "stage"> & Partial<Pick<Expense, "submitterId" | "reimburseePersonId">>;
type SentExpense<T extends StoredExpense> = Omit<T, "stage"> & { state: Expense["stage"] };

/** Expense rows as a response carries them: `state` is the `stage` column, and each party names the live person. */
export async function sentExpenses<T extends StoredExpense>(rows: T[]): Promise<SentExpense<T>[]> {
  return withLiveParties(rows.map(({ stage, ...row }) => ({ ...row, state: stage })));
}

/** One row through `sentExpenses`; no row stays none. */
export async function sentExpense<T extends StoredExpense>(row: T | null): Promise<SentExpense<T> | null> {
  return row && (await sentExpenses([row]))[0];
}
