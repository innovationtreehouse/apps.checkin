import { ServiceError, type StuckItem } from "@checkin/component-kit";
import { ExpenseReceivedOrgEventStatus, ReceivedExpensePayloadStatus } from "./generated/prisma/enums";
import type { Prisma } from "./generated/prisma/client";
import { db } from "./db";
import { getOrgId } from "./runtime";
import { retryQbPost } from "./lib/expense-qb-processor";
import { retryOutcomeNotice, STUCK_NOTICE } from "./lib/outcome-notices";
import type { Actor } from "./lib/workflow-engine";
import { NO_SINGLE_ACCOUNT, retryPreparation, retryRefusal } from "./services/holdService";
import { retryCatalogEvent } from "./services/catalogEventConsumer";
import { retryFailedPayload } from "./services/intakeService";

const INTAKE = "intake" as const;
const CATALOG_EVENT = "catalog event" as const;
const QB_PROCESSING = "QuickBooks processing" as const;
const QB_POSTING = "QuickBooks posting" as const;
const OUTCOME_EMAIL = "outcome email" as const;
/** Every step `stuckItems` reports. */
export type ExpenseStuckStep = typeof INTAKE | typeof CATALOG_EVENT | typeof QB_PROCESSING | typeof QB_POSTING | typeof OUTCOME_EMAIL;

/** An open expense whose QuickBooks post failed and waits, stuck. */
const FAILED_POST: Prisma.ExpenseWhereInput = { state: { notIn: ["qb_error", "rejected"] }, qbMatchState: "NEEDS_FINANCE", qbFirstFailedAt: { not: null } };

/**
 * Receipt payloads and catalog events that failed to apply, expenses that failed to prepare for
 * QuickBooks (qb_error), expenses whose QuickBooks post failed (NEEDS_FINANCE with a first
 * failure), and outcome emails not handed to the email outbox, each timed by its first failure. A qb_error expense with no stamp is timed from its submission.
 */
export async function stuckItems(): Promise<StuckItem<ExpenseStuckStep>[]> {
  const orgId = await getOrgId();
  const [payloads, events, expenses, notices] = await Promise.all([
    db.receivedExpensePayload.findMany({ where: { orgId, status: ReceivedExpensePayloadStatus.failed }, select: { receiptId: true, receivedAt: true, firstFailedAt: true } }),
    db.expenseReceivedOrgEvent.findMany({ where: { orgId, status: ExpenseReceivedOrgEventStatus.failed }, select: { id: true, receivedAt: true, firstFailedAt: true } }),
    db.expense.findMany({
      where: { orgId, OR: [{ state: "qb_error" }, FAILED_POST] },
      select: { id: true, state: true, qbFirstFailedAt: true, submittedAt: true },
    }),
    db.expenseOutcomeNotice.findMany({ where: { orgId, ...STUCK_NOTICE }, select: { id: true, expenseId: true, firstFailedAt: true } }),
  ]);
  return [
    ...payloads.map((p) => ({ id: p.receiptId, step: INTAKE, href: `/receipts/${p.receiptId}`, failedAt: p.firstFailedAt ?? p.receivedAt })),
    ...events.map((e) => ({ id: String(e.id), step: CATALOG_EVENT, href: null, failedAt: e.firstFailedAt ?? e.receivedAt })),
    ...expenses.map((e) => ({
      id: e.id,
      step: e.state === "qb_error" ? QB_PROCESSING : QB_POSTING,
      href: `/expense/expenses/${e.id}`,
      failedAt: e.qbFirstFailedAt ?? e.submittedAt,
    })),
    ...notices.flatMap((n) => (n.firstFailedAt ? [{ id: String(n.id), step: OUTCOME_EMAIL, href: `/expense/expenses/${n.expenseId}`, failedAt: n.firstFailedAt }] : [])),
  ];
}

/**
 * Runs the item's step once for the person `by` who pressed Retry; a QuickBooks step reads the live
 * catalog, as finance's Retry does. Safe to repeat: intake's "already applied" check, the event ledger
 * and the post's claim hold. A step that fails again stays stuck with its first failure time and
 * answers an error that carries no error text; one that is not stuck answers 404.
 */
export async function retryStuckItem({ id, step }: { id: string; step: string }, by: Actor): Promise<void> {
  switch (step) {
    case INTAKE:
      return retryFailedPayload(id);
    case CATALOG_EVENT:
      return retryCatalogEvent(Number(id));
    case QB_PROCESSING: {
      const orgId = await getOrgId();
      if (!(await db.expense.findFirst({ where: { id, orgId, state: "qb_error" }, select: { id: true } }))) throw new ServiceError(404, "No failed QuickBooks processing for this expense");
      return retryPreparation(orgId, id, by);
    }
    case QB_POSTING: {
      const orgId = await getOrgId();
      if (!(await db.expense.findFirst({ where: { id, orgId, ...FAILED_POST }, select: { id: true } }))) throw new ServiceError(404, "No failed QuickBooks post for this expense");
      const outcome = await retryQbPost(orgId, id, by);
      if (outcome === false) throw new ServiceError(409, NO_SINGLE_ACCOUNT);
      const refusal = retryRefusal(outcome);
      if (refusal) throw refusal;
      return;
    }
    case OUTCOME_EMAIL:
      return retryOutcomeNotice(Number(id));
    default:
      throw new ServiceError(404, `No step ${step} in expense`);
  }
}
