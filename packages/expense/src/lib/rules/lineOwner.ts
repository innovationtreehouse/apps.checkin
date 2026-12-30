import { ServiceError } from "@checkin/component-kit";
import type { ExpenseState } from "../../db/schema";
import { LineItemOwnerApprovalStatus } from "../../generated/prisma/enums";
import { APPROVABLE_STATUSES, CLOSED_STATES } from "../signoff";

/** A bucket whose org-level flag is being changed, read as its new value before the change commits. */
export interface BucketFlip {
  bucketId: number;
  orgLevel: boolean;
}

interface ExpenseFacts {
  needsReimbursement: boolean;
  backfill: boolean;
  state: ExpenseState;
}

interface ApprovalFacts {
  status: LineItemOwnerApprovalStatus;
  decidedByUserId: number | null;
}

/** An approved line that names no approver: the system's approval, or one recorded at intake. */
export function approvedByNobody(a: ApprovalFacts): boolean {
  return a.status === LineItemOwnerApprovalStatus.approved && a.decidedByUserId === null;
}

/** Whether the system gives and takes back approvals on the expense: an open card charge that is not a backfill. */
export function takesSystemApprovals(expense: ExpenseFacts): boolean {
  return !expense.needsReimbursement && !expense.backfill && !CLOSED_STATES.has(expense.state);
}

/**
 * Which approvals the system gives, and which lines reopen because their bucket is now a
 * program's. `orgLevelBuckets` are the org-level buckets as the host answers; `flip` overrides
 * its own bucket. A line with no bucket is left alone.
 */
export function systemApprovalChanges<A extends ApprovalFacts & { lineItemId: number; budgetOwnerId: number | null }>(
  expense: ExpenseFacts,
  approvals: A[],
  orgLevelBuckets: ReadonlySet<number>,
  flip?: BucketFlip,
): { approve: A[]; reopen: number[] } {
  const approve: A[] = [];
  const reopen: number[] = [];
  if (!takesSystemApprovals(expense)) return { approve, reopen };
  for (const a of approvals) {
    if (a.budgetOwnerId === null) continue;
    const orgLevel = flip?.bucketId === a.budgetOwnerId ? flip.orgLevel : orgLevelBuckets.has(a.budgetOwnerId);
    if (orgLevel && APPROVABLE_STATUSES.has(a.status)) approve.push(a);
    else if (!orgLevel && approvedByNobody(a)) reopen.push(a.lineItemId);
  }
  return { approve, reopen };
}

/**
 * The bucket a line starts in, or null for FINANCE to assign one. A backfill keeps its mapped
 * bucket even when that is no longer live.
 */
export function lineOwner(mapped: number | null, backfill: boolean, live: ReadonlySet<number>): number | null {
  return mapped !== null && (backfill || live.has(mapped)) ? mapped : null;
}

/**
 * How FINANCE's bucket choice applies to a line, or its refusal: `moving` takes the system's
 * approval back first, `settling` answers an exception.
 */
export function assignMode({ state, status, systemApproved }: {
  state: ExpenseState;
  status: LineItemOwnerApprovalStatus;
  systemApproved: boolean;
}): "moving" | "settling" | ServiceError {
  if (systemApproved) return "moving";
  if (state !== "owner_approval") return new ServiceError(400, "Expense is not in owner_approval state");
  if (status !== LineItemOwnerApprovalStatus.exception_raised) return new ServiceError(400, "Item is not in exception_raised status");
  return "settling";
}

/** Why a system-approved line no longer moves, or null. The facts are read under the expense lock. */
export function moveRefusal({ state, treasurerSigned, stillSystemApproved }: {
  state: ExpenseState;
  treasurerSigned: boolean;
  stillSystemApproved: boolean;
}): ServiceError | null {
  if (CLOSED_STATES.has(state)) return new ServiceError(400, `Expense is ${state}`);
  if (treasurerSigned) return new ServiceError(409, "The Treasurer has signed this line; its bucket no longer moves");
  if (!stillSystemApproved) return new ServiceError(409, "This line changed; reload");
  return null;
}
