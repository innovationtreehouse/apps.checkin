// S2 callee: the orchestrator hands over a completed receipt's money side. Idempotent on
// receiptId — the "already applied" check lives here, so the in-process caller gets it.
import { ExpenseProvisionalResolutionKind, ProvisionalItemMapStatus, ReceivedExpensePayloadStatus } from "../generated/prisma/enums";
import { CompletedReceiptSchema, type CompletedReceipt } from "@checkin/receipt-types";
import { db, isUniqueConstraintError } from "../db";
import { assertOrg, expenseRuntime, getExpenseRuntime, getOrgId } from "../runtime";
import { logError } from "../lib/logger";
import { FAILED_AGAIN } from "../lib/retry";
import type { ExpenseIntake } from "../contract";
import { initFinancialFlow, checkApprovalAutoTransition } from "../lib/financial-flow";
import { withinEverydayLimits } from "../lib/signoff";
import { SYSTEM_ACTOR } from "../lib/system-actor";
import { createProvisionalItemMapRepository } from "../repositories/provisionalItemMap";
import { createProvisionalResolutionRepository } from "../repositories/provisionalResolution";
import { createProvisionalItemMapService } from "./provisionalItemMapService";
import { readExpenseSettings } from "./settingsService";
import { oweConfirmationRequest, sendOutcomeNotices } from "../lib/outcome-notices";
import { recordSubmitterSeats } from "./submitterSeatService";
import { ServiceError } from "@checkin/component-kit";
import { formatCents, receiptMath } from "@checkin/money";
import { create } from "@checkin/lifecycle";
import { expenseMachine } from "../workflows/expense.machine";

/** A stored payload as the contract reads it now, so a code it normalizes does not count as a difference. */
function asParsed(payloadJson: string): string {
  const stored = CompletedReceiptSchema.safeParse(JSON.parse(payloadJson));
  return stored.success ? JSON.stringify(stored.data) : payloadJson;
}

/**
 * Refusals at arrival (schema, org, a changed payload for a built expense) throw. Once the payload
 * is stored expense owns it: a failure building the expense leaves the stored row "failed", stuck
 * until a person retries it, and the call returns "accepted".
 */
export async function receiveCompletedReceipt(
  raw: unknown,
): Promise<{ receiptId: string; status: "created" | "already_applied" | "accepted" }> {
  return receive(raw, { replay: false });
}

async function receive(raw: unknown, { replay }: { replay: boolean }): Promise<{ receiptId: string; status: "created" | "already_applied" | "accepted" }> {
  const receipt = CompletedReceiptSchema.parse(raw);
  await assertOrg(receipt.orgId);
  const { receiptId } = receipt;

  const existingPayload = await db.receivedExpensePayload.findFirst({ where: { receiptId }, select: { status: true, payloadJson: true } });
  if (existingPayload?.status === ReceivedExpensePayloadStatus.applied) return { receiptId, status: "already_applied" };

  const { differenceCents } = receiptMath(receipt.lineItems, receipt, receipt.receiptTotalCents);
  if (differenceCents !== 0) {
    throw new ServiceError(422, `Receipt ${receipt.receiptId}'s lines, shipping, tax, tip, fee and discount add up to ${formatCents(receipt.receiptTotalCents + differenceCents)}, not its total ${formatCents(receipt.receiptTotalCents)}`);
  }

  // Once the expense exists it was built from the stored payload, so a replay must match it.
  const payloadJson = JSON.stringify(receipt);
  if (existingPayload && asParsed(existingPayload.payloadJson) !== payloadJson && (await db.expense.count({ where: { id: receiptId } })) > 0) {
    throw new ServiceError(409, `Receipt ${receiptId} was already received with a different payload`);
  }

  // Record arrival as "received"; "applied" is written only after processing commits, so a crash
  // in between leaves a row the next call (or the catch-up sweep) finishes. A resend keeps the
  // first failure's time.
  const arrival = { orgId: receipt.orgId, payloadJson, status: ReceivedExpensePayloadStatus.received, receivedAt: new Date() };
  try {
    await db.receivedExpensePayload.upsert({ where: { receiptId }, create: { receiptId, ...arrival }, update: arrival });
  } catch (err) {
    // A concurrent call inserted the row first; processing below is idempotent.
    if (!isUniqueConstraintError(err)) throw err;
  }

  let created: boolean;
  try {
    created = await processCompletedReceipt(receipt);
  } catch (err) {
    const kind = expenseRuntime.failed(replay ? "intake-replay" : "intake", err, `receipt ${receiptId}`);
    logError("intake_build_failed", { receiptId, kind }, err);
    // A row left "received" is finished by the daily sweep.
    await recordFailedPayload(receiptId, messageOf(err)).catch((markErr) => logError("intake_failure_not_recorded", { receiptId }, markErr));
    return { receiptId, status: "accepted" };
  }
  await db.receivedExpensePayload.update({ where: { receiptId }, data: { status: ReceivedExpensePayloadStatus.applied, failureReason: null, firstFailedAt: null } });
  return { receiptId, status: created ? "created" : "already_applied" };
}

/** Marks the payload failed with `reason`, stamping its first failure once. */
async function recordFailedPayload(receiptId: string, reason: string): Promise<void> {
  const notApplied = { receiptId, status: { not: ReceivedExpensePayloadStatus.applied } };
  await db.receivedExpensePayload.updateMany({ where: notApplied, data: { status: ReceivedExpensePayloadStatus.failed, failureReason: reason } });
  await db.receivedExpensePayload.updateMany({ where: { ...notApplied, firstFailedAt: null }, data: { firstFailedAt: new Date() } });
}

/** Catch-up sweep: finishes payloads left "received" by a call that stopped before recording an outcome. Capped; counts only. */
export async function replayReceivedPayloads(limit = 50): Promise<{ applied: number; failed: number }> {
  const rows = await db.receivedExpensePayload.findMany({
    where: { orgId: await getOrgId(), status: ReceivedExpensePayloadStatus.received },
    orderBy: { receivedAt: "asc" },
    take: limit,
    select: { receiptId: true, payloadJson: true },
  });
  const counts = { applied: 0, failed: 0 };
  for (const r of rows) counts[(await replayOne(r)) ? "applied" : "failed"]++;
  return counts;
}

/** Retry of a failed payload: builds its expense once from the stored payload. 404 when no payload of this org is failed, 409 when it fails again. */
export async function retryFailedPayload(receiptId: string): Promise<void> {
  const row = await db.receivedExpensePayload.findFirst({ where: { receiptId, orgId: await getOrgId(), status: ReceivedExpensePayloadStatus.failed }, select: { receiptId: true, payloadJson: true } });
  if (!row) throw new ServiceError(404, "No failed intake for this receipt");
  if (!(await replayOne(row))) throw new ServiceError(409, FAILED_AGAIN);
}

/** True when the stored payload built its expense; a failure is recorded on the row. Never throws. */
async function replayOne(row: { receiptId: string; payloadJson: string }): Promise<boolean> {
  const { receiptId } = row;
  const stored = storedPayload(row.payloadJson);
  try {
    if (!stored.ok) {
      await recordFailedPayload(receiptId, `The stored payload no longer passes the receipt contract: ${stored.reason}`);
      return false;
    }
    return (await receive(stored.payload, { replay: true })).status !== "accepted";
  } catch (err) {
    expenseRuntime.failed("intake-replay", err, `receipt ${receiptId}`);
    logError("intake_replay_failed", { receiptId }, err);
    await recordFailedPayload(receiptId, messageOf(err)).catch((markErr) => logError("intake_failure_not_recorded", { receiptId }, markErr));
    return false;
  }
}

function storedPayload(payloadJson: string): { ok: true; payload: unknown } | { ok: false; reason: string } {
  try {
    const payload: unknown = JSON.parse(payloadJson);
    const parsed = CompletedReceiptSchema.safeParse(payload);
    return parsed.success ? { ok: true, payload } : { ok: false, reason: parsed.error.message };
  } catch (err) {
    return { ok: false, reason: messageOf(err) };
  }
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export const expenseIntake: ExpenseIntake = { receive: receiveCompletedReceipt };

/**
 * Creates the expense, tracks its provisional GTINs and starts its flow; true when this call
 * created the expense. Every step is idempotent, so a retry or a concurrent call resumes
 * wherever a previous call stopped.
 */
async function processCompletedReceipt(receipt: CompletedReceipt): Promise<boolean> {
  let created = false;
  const existingExpense = await db.expense.findFirst({ where: { id: receipt.receiptId }, select: { id: true } });
  if (!existingExpense) {
    try {
      await createExpense(receipt);
      created = true;
    } catch (err) {
      // A concurrent call created the expense first.
      if (!isUniqueConstraintError(err)) throw err;
    }
  }
  await trackProvisionals(receipt);
  await startFlow(receipt);
  return created;
}

async function createExpense(receipt: CompletedReceipt): Promise<void> {
  const reimburseePersonId = await resolvedReimbursee(receipt.reimburseePersonId ?? null);
  await db.$transaction(async (tx) => {
    const settings = await readExpenseSettings(tx, receipt.orgId);
    const review = receiptReviewOf(receipt);
    await create(tx, expenseMachine, {
      id: receipt.receiptId,
      orgId: receipt.orgId,
      submitterId: receipt.submitterId,
      vendorName: receipt.vendorName,
      receiptNumber: receipt.receiptNumber,
      orderNumber: receipt.orderNumber,
      currency: receipt.currency,
      taxCents: receipt.taxCents,
      shippingCents: receipt.shippingCents,
      tipCents: receipt.tipCents,
      feeCents: receipt.feeCents,
      discountCents: receipt.discountCents,
      receiptTotalCents: receipt.receiptTotalCents,
      originalCurrency: receipt.originalCurrency ?? null,
      originalTotalCents: receipt.originalTotalCents ?? null,
      receiptDate: receipt.receiptDate,
      needsReimbursement: receipt.needsReimbursement,
      reimbursementFor: receipt.reimbursementFor,
      reimburseePersonId,
      submittedAt: new Date(receipt.submittedAt),
      backfill: receipt.backfill,
      everydayWithinLimits: withinEverydayLimits(
        { receiptTotalCents: receipt.receiptTotalCents, unitPricesCents: receipt.lineItems.map((li) => li.unitPriceCents) },
        settings,
      ),
      everydayTotalLimitCents: settings.everydayTotalLimitCents,
      everydayItemLimitCents: settings.everydayItemLimitCents,
      receiptReview: review ? { create: review } : undefined,
    });

    const lineItemIds: number[] = [];
    for (const li of receipt.lineItems) {
      const { id } = await tx.expenseLineItem.create({
        data: {
          expenseId: receipt.receiptId,
          receiptLineItemId: li.receiptLineItemId,
          lineNumber: li.lineNumber,
          description: li.description,
          partNumber: li.partNumber,
          manufacturer: li.manufacturer,
          quantity: li.quantity,
          unitPriceCents: li.unitPriceCents,
          totalPriceCents: li.totalPriceCents,
          // A non-inventory line is no catalog part, so it keeps no GTIN to map an owner by.
          gtin13: li.nonInventory ? null : li.gtin13,
          isDelayed: li.isDelayed,
          nonInventory: li.nonInventory ?? false,
        },
      });
      lineItemIds.push(id);
    }

    // The person reimbursed's confirmation signs every line: theirs, or a Board member's on their behalf.
    const confirmation = receipt.submitterConfirmation;
    if (receipt.needsReimbursement && !receipt.backfill && reimburseePersonId !== null && confirmation?.confirmedByPersonId === reimburseePersonId) {
      const signer = { userId: confirmation.onBehalfByPersonId ?? reimburseePersonId, username: null };
      await recordSubmitterSeats(tx, receipt.receiptId, lineItemIds, signer, { reimburseePersonId, confirmedAt: confirmation.confirmedAt, reason: confirmation.onBehalfReason });
    }
    await oweConfirmationRequest(tx, receipt.orgId, receipt.receiptId);
  });
  await sendOutcomeNotices([receipt.receiptId]);
}

/** The receipt review to store with the expense, or null when the receipt sent neither part. */
function receiptReviewOf({ taxReviewRequired, financeReview }: CompletedReceipt) {
  if (taxReviewRequired === undefined && !financeReview) return null;
  return {
    taxReviewRequired: taxReviewRequired ?? null,
    reasons: financeReview?.reasons ?? [],
    approvedTaxCents: financeReview?.taxCents ?? null,
    approvedByUserId: financeReview?.decidedByPersonId ?? null,
    note: financeReview?.note ?? null,
    approvedAt: financeReview ? new Date(financeReview.decidedAt) : null,
  };
}

/** The receipt's reimbursee when it names a checkin Person; an unresolvable id is held as unknown. */
async function resolvedReimbursee(personId: number | null): Promise<number | null> {
  return personId !== null && (await getExpenseRuntime().signoff.personExists(personId)) ? personId : null;
}

async function trackProvisionals(receipt: CompletedReceipt): Promise<void> {
  const provisionalItemMapRepo = createProvisionalItemMapRepository(db);
  const provisionalResolutionRepo = createProvisionalResolutionRepository(db);
  const provisionalItemMapService = createProvisionalItemMapService({
    provisionalRepo: provisionalItemMapRepo,
    resolutionRepo: provisionalResolutionRepo,
    db,
  });

  for (const li of receipt.lineItems) {
    if (li.isProvisional && li.gtin13) {
      await db.provisionalItemMap.createMany({
        data: [{ provisionalGtin13: li.gtin13, orgId: receipt.orgId, status: ProvisionalItemMapStatus.pending }],
        skipDuplicates: true,
      });

      // Reconcile-on-ingest: a catalog S5 resolution may have arrived before this row existed.
      // The fact is recorded durably (provisional_resolutions); the service methods are idempotent.
      const resolution = await provisionalResolutionRepo.findByGtin(receipt.orgId, li.gtin13);
      if (resolution) {
        switch (resolution.kind) {
          case ExpenseProvisionalResolutionKind.approved:
            if (resolution.realGtin13) {
              await provisionalItemMapService.approveProvisional(receipt.orgId, li.gtin13, resolution.realGtin13);
            }
            break;
          case ExpenseProvisionalResolutionKind.mapped_to_existing:
            if (resolution.realGtin13) {
              await provisionalItemMapService.mapProvisionalToExisting(receipt.orgId, li.gtin13, resolution.realGtin13);
            }
            break;
          case ExpenseProvisionalResolutionKind.rejected:
            await provisionalItemMapService.rejectProvisional(receipt.orgId, li.gtin13, resolution.rejectionReason ?? undefined);
            break;
        }
      }
    }
  }
}

// Starts the flow once (initFinancialFlow claims the pending expense); pre-approved lines
// (backfill, org-level buckets) then drive owner_approval straight through. The backfill flag is
// the stored expense's, never the incoming payload's.
async function startFlow(receipt: CompletedReceipt): Promise<void> {
  const { backfill } = await db.expense.findUniqueOrThrow({ where: { id: receipt.receiptId }, select: { backfill: true } });
  await initFinancialFlow(receipt.receiptId, receipt.orgId, backfill);
  await checkApprovalAutoTransition(receipt.receiptId, SYSTEM_ACTOR);
}
