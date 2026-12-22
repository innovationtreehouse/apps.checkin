import { LineItemOwnerApprovalStatus } from "../generated/prisma/enums";
import { db, type Tx } from "../db";
import { createPartOwnerRepository } from "../repositories/partOwner";
import { getExpenseRuntime } from "../runtime";
import { checkAndProcessExpense } from "./expense-qb-processor";
import { classifyCapital, isTerminalApproval, anyRejected } from "./expense-rules";
import { advanceWorkflow, advanceWorkflowInTx, unlessRaceLost, type Actor } from "./workflow-engine";
import { SYSTEM_ACTOR } from "./system-actor";
import { logError } from "./logger";
import { clearFrom, lockBucketLines, lockExpense } from "./signoff-facts";
import { route } from "@checkin/lifecycle";
import { allApprovalsTerminal, flowStarted } from "../workflows/expense.routing";
import { APPROVABLE_STATUSES, CLOSED_STATES, reimburseeUnknown } from "./signoff";
import { writeAudit } from "./audit";
import { unitCosts, unitsOf } from "./capital-register";
import { bookedLineCents } from "../qb-write";
import { readExpenseSettings } from "../services/settingsService";

const partOwners = createPartOwnerRepository(db);

/** Buckets a line may be assigned to: listed by the host, not archived. */
export async function liveBucketIds(): Promise<Set<number>> {
  return new Set((await getExpenseRuntime().budgetOwners.list()).filter((b) => !b.archivedAt).map((b) => b.id));
}

/** A bucket whose org-level flag is being changed, read as its new value before the change commits. */
export interface BucketFlip {
  bucketId: number;
  orgLevel: boolean;
}

/**
 * Gives or takes back the system's approval on each card-charge line of the expense, inside a
 * transaction holding its expense lock: a line in an org-level bucket is approved with no approver;
 * a system-approved line now in a program bucket reopens, with its later seats, for the program
 * approver. Reimbursements and backfills keep their approvals.
 */
export async function deriveSystemApprovals(tx: Tx, actor: Actor, expenseId: string, flip?: BucketFlip): Promise<void> {
  const expense = (await tx.expense.findUnique({ where: { id: expenseId }, select: { needsReimbursement: true, backfill: true, stage: true } }))!;
  if (expense.needsReimbursement || expense.backfill || CLOSED_STATES.has(expense.stage)) return;
  const approvals = await tx.lineItemOwnerApproval.findMany({ where: { expenseId, budgetOwnerId: { not: null } }, orderBy: { id: "asc" } });
  const orgLevel = async (bucketId: number) =>
    flip?.bucketId === bucketId ? flip.orgLevel : (await getExpenseRuntime().signoff.bucketApprovers(bucketId)).orgLevel;
  const reopen: number[] = [];
  for (const a of approvals) {
    const org = await orgLevel(a.budgetOwnerId!);
    if (org && APPROVABLE_STATUSES.has(a.status)) {
      await tx.lineItemOwnerApproval.update({ where: { id: a.id }, data: { status: LineItemOwnerApprovalStatus.approved, decidedAt: new Date(), decidedByUserId: null, notes: null } });
      await writeAudit(tx, actor, { expenseId, action: "line_item_approved_org_level", lineItemId: a.lineItemId, valueBefore: a.status, valueAfter: LineItemOwnerApprovalStatus.approved });
    } else if (!org && a.status === LineItemOwnerApprovalStatus.approved && a.decidedByUserId === null) {
      reopen.push(a.lineItemId);
    }
  }
  if (reopen.length > 0) await clearFrom(tx, actor, expenseId, reopen, "APPROVAL", "the line's bucket is a program bucket; its approver approves it");
}

/** Creates the line approvals and leaves `pending`. A no-op when another call already started the flow. */
export async function initFinancialFlow(expenseId: string, orgId: string, backfill = false): Promise<void> {
  const lineItems = await db.expenseLineItem.findMany({ where: { expenseId } });

  // Resolve owners before opening a transaction. Outside backfill, a mapped bucket that is no
  // longer live leaves the line unresolved, for FINANCE to assign. A non-inventory line has no part
  // to map, so FINANCE always assigns it.
  const resolvedOwners = new Map<number, number | null>();
  const live = await liveBucketIds();
  for (const li of lineItems) {
    const mapped = li.gtin13 && !li.nonInventory ? await partOwners.resolveItemOwner(orgId, li.gtin13) : null;
    resolvedOwners.set(li.id, mapped !== null && (backfill || live.has(mapped)) ? mapped : null);
  }

  // Backfill: owner re-signoff is skipped (already approved historically) — treat owners as resolved
  // and pre-approve every line so the flow advances straight through owner_approval.
  const allHaveOwners = backfill || (lineItems.length > 0 && lineItems.every((li) => resolvedOwners.get(li.id) !== null));
  const event = route(flowStarted, "pending", { allOwnersResolved: allHaveOwners });
  const now = new Date();

  // Approval creation and state transition are atomic: either both land or neither does.
  await db.$transaction(async (tx) => {
    // Row-locking claim on the pending expense: a concurrent caller waits here, then finds it started.
    await lockExpense(tx, expenseId);
    const claimed = await tx.expense.findUnique({ where: { id: expenseId }, select: { stage: true } });
    if (claimed?.stage !== "pending") return;
    for (const bucketId of new Set([...resolvedOwners.values()].filter((o): o is number => o !== null).sort((a, b) => a - b))) {
      await lockBucketLines(tx, bucketId);
    }
    for (const li of lineItems) {
      // Every line waits for its approval, unless the system gives it below; a backfill takes none.
      await tx.lineItemOwnerApproval.create({
        data: {
          expenseId,
          lineItemId: li.id,
          budgetOwnerId: resolvedOwners.get(li.id) ?? null,
          status: backfill ? LineItemOwnerApprovalStatus.approved : LineItemOwnerApprovalStatus.pending,
          decidedAt: backfill ? now : null,
          notes: backfill ? "backfill: already booked in QuickBooks" : null,
        },
      });
    }
    await deriveSystemApprovals(tx, SYSTEM_ACTOR, expenseId);
    await advanceWorkflowInTx(tx, {
      expenseId,
      orgId,
      currentState: "pending",
      event,
      actor: SYSTEM_ACTOR,
      action: "financial_flow_started",
    });
  });
}

export async function checkOwnershipAutoTransition(expenseId: string, actor: Actor): Promise<void> {
  const expense = await db.expense.findFirst({ where: { id: expenseId } });
  if (!expense || expense.stage !== "assign_ownership") return;

  const approvals = await db.lineItemOwnerApproval.findMany({ where: { expenseId } });

  const allHaveOwners = approvals.length > 0 && approvals.every((a) => a.budgetOwnerId !== null);

  if (allHaveOwners) {
    const moved = await advanceWorkflow({
      db,
      expenseId,
      orgId: expense.orgId,
      currentState: "assign_ownership",
      event: "ownersAssigned",
      actor,
      action: "state_transition",
    }).catch(unlessRaceLost);
    if (moved === null) return;
    await checkApprovalAutoTransition(expenseId, actor);
  }
}

export async function checkApprovalAutoTransition(expenseId: string, actor: Actor): Promise<void> {
  const expense = await db.expense.findFirst({ where: { id: expenseId } });
  if (!expense || expense.stage !== "owner_approval") return;

  const approvals = await db.lineItemOwnerApproval.findMany({ where: { expenseId } });

  if (approvals.length === 0) return;

  const allTerminal = approvals.every((a) => isTerminalApproval(a.status));
  if (!allTerminal) return;

  const settings = await readExpenseSettings(db, expense.orgId);

  const lineItems = await db.expenseLineItem.findMany({ where: { expenseId } });

  const booked = bookedLineCents(expense, lineItems);
  const hasCapital = classifyCapital(expense.receiptTotalCents, lineItems.map((li) => unitCosts(booked.get(li.id)!, unitsOf(li.quantity))[0]), settings);
  const rejected = anyRejected(approvals);
  // Capital review opens only once nothing can send the expense back, and naming the reimbursee can.
  if (hasCapital && !rejected && reimburseeUnknown(expense)) return;
  const event = route(allApprovalsTerminal, "owner_approval", { anyRejected: rejected, hasCapital });

  const nextState = await advanceWorkflow({
    db,
    expenseId,
    orgId: expense.orgId,
    currentState: "owner_approval",
    event,
    actor,
    action: "state_transition",
  }).catch(unlessRaceLost);

  if (nextState === "qb_pending") await drainExpense(expense.orgId, expenseId);
}

/** Drain-on-commit: run the QB step in the request that reached qb_pending. Never throws. */
export async function drainExpense(orgId: string, expenseId: string): Promise<void> {
  await checkAndProcessExpense(orgId, expenseId).catch((err) =>
    logError("qb_trigger_failed", { expenseId, orgId }, err),
  );
}
