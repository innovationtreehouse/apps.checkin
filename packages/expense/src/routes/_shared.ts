/** Scope and paging helpers for the route factories. */
import type { Prisma } from "../generated/prisma/client";
import type { ExpensePrincipal } from "../contract";
import { getExpenseRuntime } from "../runtime";
import { callerId } from "../lib/caller";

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
