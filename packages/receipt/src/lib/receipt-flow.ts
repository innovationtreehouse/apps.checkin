import { KindedError, kindOf } from "@checkin/component-kit";
import { asCurrencyCode } from "@checkin/money";
import { CompletedReceiptSchema, DEFAULT_CURRENCY, type FinancialReviewReason } from "@checkin/receipt-types";
import { db, type Db, type Tx } from "../db";
import type { ReceiptOrgSettings } from "../generated/prisma/client";
import { ingestResultSchema } from "../contract";
import { audit, CLEARED, logUnrecorded, ReceiptStateConflictError, receiptRepo, recordFailure, type Actor, type AuditEntry, type ReceiptMove, type ReceiptRow } from "../repositories/receipt";
import { getOrgId, ports } from "../runtime";
import type { ReceiptAuditAction } from "./auditActions";
import { sendDonorSync } from "./donor-sync";
import { duplicateGroup } from "./duplicateGroup";
import { liveIds } from "./livePeople";
import { route } from "@checkin/lifecycle";
import { oweConfirmationRequest, sendOutcomeNotices } from "../services/outcomeNotices";
import { NEUTRAL_CONTEXT, type ReceiptMachineContext } from "../workflows/receipt.guards";
import type { ReceiptEvent } from "../workflows/receipt.machine";
import { runPipeline } from "../workflows/receipt.routing";
import { disagreementText, receiptMath } from "./lineMath";
import { missingDetails, missingDetailsNote } from "./missingDetails";
import { describeCorrection, submitterCorrections } from "./submitterCorrections";
import { inUsDollars, isForeign, needsDollars } from "./usDollars";

type ReviewSettings = Pick<ReceiptOrgSettings, "taxExempt" | "requireFinanceReviewWithTax" | "enforceReceiptAgeLimit" | "receiptAgeLimitDays">;

/** `today` is the org's day (YYYY-MM-DD), so a receipt's age is counted in days, never from a moment. */
export function computeFinancialReviewFlags(
  settings: ReviewSettings,
  taxCents: number,
  receiptDate: string,
  isInKind: boolean,
  today: string,
): { taxReview: boolean; ageReview: boolean; futureReview: boolean; ageLimitDays: number; diffDays: number } {
  const diffDays = Math.floor((Date.parse(today) - Date.parse(receiptDate)) / (1000 * 60 * 60 * 24));
  // The org paid no tax on donated goods, so the tax check does not apply in-kind.
  const taxReview = !isInKind && taxCents > 0 && settings.taxExempt && settings.requireFinanceReviewWithTax;
  const ageLimitDays = settings.receiptAgeLimitDays;
  const ageReview = settings.enforceReceiptAgeLimit && ageLimitDays > 0 && diffDays > ageLimitDays;
  const futureReview = diffDays < 0;
  return { taxReview, ageReview, futureReview, ageLimitDays, diffDays };
}

/** Receipt fields that drive financial review; a submitter's change to one sends the receipt to finance. */
export const SUBMITTER_CORRECTION_FIELDS: readonly string[] = ["taxCents", "receiptDate"];

/**
 * The review flags for a receipt. Tax and age also check the values its submitter corrected away,
 * read from the audited field edits, so a correction never drops a reason the original raised.
 * A reading never overwrites an edited field, so every edit still describes the receipt.
 */
async function reviewFlags(row: ReceiptRow, settings: ReceiptOrgSettings, client: Db | Tx = db) {
  const edits = await client.receiptAuditLog.findMany({
    where: {
      receiptId: row.id,
      action: "field_edit" satisfies ReceiptAuditAction,
      userId: { in: await ports().personIds.storedIdsOf(row.uploadedByUserId) },
      fieldChanged: { in: [...SUBMITTER_CORRECTION_FIELDS] },
    },
    select: { fieldChanged: true, valueBefore: true },
    orderBy: [{ changedAt: "asc" }, { id: "asc" }],
  });
  const before = (field: string) =>
    edits.flatMap((e) => (e.fieldChanged === field && e.valueBefore !== null ? [e.valueBefore] : []));
  const date = row.receiptDate ?? "";
  const today = await ports().orgDates.today();
  const flags = (taxCents: number, receiptDate: string) => computeFinancialReviewFlags(settings, taxCents, receiptDate, row.isInKind, today);
  const current = flags(row.taxCents, date);
  return {
    ...current,
    taxReview: current.taxReview || before("taxCents").some((t) => flags(Number(t), date).taxReview),
    ageReview: current.ageReview || before("receiptDate").some((d) => flags(row.taxCents, d).ageReview),
    corrected: edits.length > 0,
    corrections: submitterCorrections(edits, row),
  };
}

export async function financialReviewReasons(row: ReceiptRow, settings: ReceiptOrgSettings, client?: Tx): Promise<FinancialReviewReason[]> {
  const { taxReview, ageReview, futureReview, corrected } = await reviewFlags(row, settings, client);
  const reasons: FinancialReviewReason[] = [];
  if (taxReview) reasons.push("tax");
  if (ageReview && !row.qbTxnId) reasons.push("old_date");
  if (futureReview) reasons.push("future_date");
  if (corrected) reasons.push("submitter_correction");
  if (isForeign(row)) reasons.push("foreign_currency");
  return reasons;
}

/** The column defaults; an org with no settings row reads as these. */
export const DEFAULT_RECEIPT_SETTINGS: Omit<ReceiptOrgSettings, "orgId"> = {
  taxExempt: false,
  requireFinanceReviewWithTax: true,
  enforceReceiptAgeLimit: true,
  receiptAgeLimitDays: 90,
  ocrEnabled: true,
};

/** The org's settings, or the defaults while it has no row. */
export async function getOrgSettings(orgId: string, client: Db | Tx = db): Promise<ReceiptOrgSettings> {
  return (await client.receiptOrgSettings.findUnique({ where: { orgId } })) ?? { orgId, ...DEFAULT_RECEIPT_SETTINGS };
}

/** The audit action of a mailed body discarded as a copy of a receipt from its own message. */
export const BODY_COPY_DISCARDED = "body_copy_discarded" satisfies ReceiptAuditAction;

/**
 * The earliest live member of this receipt's duplicate group still undecided against it, or
 * null when it has none and so is not held. Every member counts, earlier or later, open,
 * finalized or rejected, except one finance rejected as a copy of it, or kept in its place.
 */
export async function checkDuplicate(row: ReceiptRow): Promise<string | null> {
  const group = await duplicateGroup(row.orgId, row.id);
  const copies = await db.receiptPairDecision.findMany({
    where: { kind: "copy_of", OR: [{ receiptId: row.id }, { otherReceiptId: row.id }] },
    select: { receiptId: true, otherReceiptId: true },
  });
  const decided = new Set(copies.map((p) => (p.receiptId === row.id ? p.otherReceiptId : p.receiptId)));
  return group?.members.find((m) => m.id !== row.id && m.state !== "discarded" && !decided.has(m.id))?.id ?? null;
}

/**
 * The confirmation that signs a reimbursement: the person reimbursed's, given by them or by a Board
 * member on their behalf. A confirmation with no recorded confirmer was the uploader's, so it counts
 * only when the uploader is the person reimbursed.
 */
function submitterConfirmation(row: ReceiptRow) {
  if (!row.reviewedAt || !row.needsReimbursement || row.reimburseePersonId == null) return undefined;
  const confirmer = row.reviewedByUserId ?? (row.uploadedByUserId === row.reimburseePersonId ? row.uploadedByUserId : null);
  if (confirmer === null) return undefined;
  return {
    confirmedByPersonId: row.reimburseePersonId,
    onBehalfByPersonId: confirmer === row.reimburseePersonId ? undefined : confirmer,
    onBehalfReason: confirmer === row.reimburseePersonId ? undefined : (row.reviewedOnBehalfReason ?? undefined),
    confirmedAt: row.reviewedAt.toISOString(),
  };
}

/**
 * S1: deliver a finalized receipt to workflow-mapping. Never throws: a failure leaves `pushedAt`
 * null, a `push_failed` audit row with its kind in `valueBefore`, and the receipt stuck until a
 * person retries it. A receipt whose donor sync is still pending is held back, so donations has
 * the final in-kind state (and refuses any older call still in flight) before the money side
 * reaches it. A receipt that is not finalized is refused before anything is sent or written.
 * The push holds the receipt's push lock until `pushedAt` commits, so of two at once one delivers
 * and the other waits, then answers true without sending or writing anything. Only pushes take
 * that lock, so edits and duplicate decisions never wait on a push. A failure is recorded before
 * the lock is released, so a waiting push that then delivers clears it. A crash rolls the lock
 * back and leaves the receipt undelivered, so the Problems list can retry it.
 */
export async function pushReceipt(receiptId: string, actor: Actor | null): Promise<boolean> {
  try {
    const orgId = await getOrgId();
    return await db.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('receipt_push'), hashtext(${receiptId}))`;
        const claimed = await tx.receipt.findFirst({ where: { id: receiptId, orgId }, select: { pushedAt: true, details: { select: { stage: true } } } });
        if (claimed?.details?.stage !== "receipt_finalized") return false;
        if (claimed.pushedAt) return true;
        return deliver(tx, receiptId, orgId, actor).catch(async (err: unknown) => {
          await recordPushFailure(tx, receiptId, actor, err);
          return false;
        });
      },
      { timeout: PUSH_LOCK_MS },
    );
  } catch (err) {
    console.error(`[receipt] push failed for receipt ${receiptId}:`, err);
    await audit(db, receiptId, actor, pushFailed(err)).catch(() => undefined);
    await recordFailure(db, receiptId, err).catch(logUnrecorded(receiptId));
    return false;
  }
}

/** The audit entry of a failed push, with the failure's kind in `valueBefore`. */
const pushFailed = (err: unknown): AuditEntry => ({ action: "push_failed", valueBefore: kindOf(err), valueAfter: err instanceof Error ? err.message : String(err) });

/** Records a failed push inside its transaction; a write that fails here rolls back to the outer catch. */
async function recordPushFailure(tx: Tx, receiptId: string, actor: Actor | null, err: unknown): Promise<void> {
  console.error(`[receipt] push failed for receipt ${receiptId}:`, err);
  await audit(tx, receiptId, actor, pushFailed(err));
  await recordFailure(tx, receiptId, err);
}

/** How long one push, the receiver's call included, may hold the receipt's push lock. */
const PUSH_LOCK_MS = 2 * 60_000;

/** Sends the claimed receipt and stamps `pushedAt` in the claim's transaction. Throws on any failure. */
async function deliver(tx: Tx, receiptId: string, orgId: string, actor: Actor | null): Promise<boolean> {
  await sendDonorSync(receiptId, actor);
  const row = await receiptRepo.find(receiptId, orgId);
  if (!row) throw new Error(`receipt ${receiptId} not found`);
  if (row.donorSync === "pending") {
    await audit(db, receiptId, actor, { action: "push_deferred", valueAfter: "donor sync pending" });
    return false;
  }
  if (needsDollars(row)) throw new KindedError("data", `receipt ${receiptId} is in ${row.currency} and has no US dollar total`);
  const printedLines = await receiptRepo.listLineItems(receiptId);
  // The dollar total finance entered; null on a receipt in US dollars.
  const usdTotalCents = isForeign(row) ? row.usdTotalCents : null;
  const { charges, lines } = usdTotalCents === null ? { charges: row, lines: printedLines } : inUsDollars(row, printedLines, usdTotalCents);
  const review = await db.receiptFinanceReview.findUnique({ where: { receiptId } });
  // Like the receipt's own person columns, an id naming nobody live goes as stored: expense keeps it as a record.
  const decider = review && (await liveIds([review.decidedByUserId])).get(review.decidedByUserId);
  const { taxReview } = computeFinancialReviewFlags(await getOrgSettings(orgId), row.taxCents, row.receiptDate ?? "", row.isInKind, await ports().orgDates.today());
  const payload = CompletedReceiptSchema.refine((r) => r.orgId === orgId, {
    message: "receipt orgId does not match this org",
    path: ["orgId"],
  }).parse({
    receiptId,
    orgId,
    submitterId: row.uploadedByUserId,
    vendorName: row.retailer ?? null,
    receiptNumber: row.receiptNumber ?? null,
    orderNumber: row.orderNumber ?? null,
    currency: DEFAULT_CURRENCY,
    taxCents: charges.taxCents,
    shippingCents: charges.shippingCents,
    tipCents: charges.tipCents,
    feeCents: charges.feeCents,
    discountCents: charges.discountCents,
    receiptTotalCents: usdTotalCents ?? row.receiptTotalCents,
    ...(usdTotalCents !== null && { originalCurrency: row.currency, originalTotalCents: row.receiptTotalCents }),
    receiptDate: row.receiptDate ?? null,
    needsReimbursement: row.needsReimbursement,
    reimbursementFor: row.reimbursementFor ?? null,
    reimburseePersonId: row.reimburseePersonId ?? undefined,
    submittedAt: new Date().toISOString(),
    // QB-linked ⇒ historical backfill: downstream skips the QB re-post.
    backfill: !!row.qbTxnId,
    isInKind: row.isInKind,
    submitterConfirmation: submitterConfirmation(row),
    financeReview:
      review?.outcome === "approved"
        ? {
            outcome: review.outcome,
            reasons: review.reasons,
            decidedByPersonId: decider ?? review.decidedByUserId,
            note: review.note,
            // Finance approved the printed tax, so the approval covers that tax in dollars.
            taxCents: review.taxCents === row.taxCents ? charges.taxCents : (review.taxCents ?? undefined),
            decidedAt: review.decidedAt.toISOString(),
          }
        : undefined,
    taxReviewRequired: taxReview,
    lineItems: lines.map((li) => ({
      receiptLineItemId: li.id,
      lineNumber: li.lineNumber,
      description: li.description,
      partNumber: li.partNumber ?? null,
      manufacturer: li.manufacturer ?? null,
      quantity: li.quantity,
      unitPriceCents: li.unitPriceCents,
      totalPriceCents: li.totalPriceCents,
      isDelayed: li.isDelayed,
    })),
  });
  const answer = ingestResultSchema.safeParse(await ports().receiptSink.ingestReceipt(payload));
  // An answer we can't read is our bug, not mapping refusing the receipt.
  if (!answer.success) throw new Error(`workflow-mapping answer unreadable: ${answer.error.message}`);
  await tx.receipt.update({ where: { id: receiptId }, data: { pushedAt: new Date(), ...CLEARED } });
  await audit(tx, receiptId, actor, { action: "pushed", valueAfter: answer.data.created ? "created" : "replayed" });
  return true;
}

async function finalizeReceipt(row: ReceiptRow, actor: Actor | null): Promise<void> {
  await receiptRepo.move(row, "finalize", {
    core: CLEARED,
    detail: { validationNotes: null },
    audit: { action: "finalized", fieldChanged: "state", valueBefore: row.state, valueAfter: "receipt_finalized" },
  }, actor);
  await pushReceipt(row.id, actor);
}

/**
 * Moves a receipt whose checks threw into `flow_error` with `failed` as its audit row. A receipt
 * already there stays, and its failure is audited all the same. False when the receipt has moved
 * on since it was read, and nothing is written.
 */
async function recordFlowFailure(row: ReceiptRow, failed: AuditEntry, actor: Actor | null): Promise<boolean> {
  if (row.state === "uploaded") {
    try {
      await receiptRepo.move(row, "failFlow", { audit: failed }, actor);
      return true;
    } catch (conflict) {
      if (conflict instanceof ReceiptStateConflictError) return false;
      throw conflict;
    }
  }
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM receipt_details WHERE id = ${row.id} FOR UPDATE`;
    const now = await tx.receiptDetail.findFirst({ where: { id: row.id, orgId: row.orgId }, select: { stage: true } });
    if (now?.stage !== row.state) return false;
    await audit(tx, row.id, actor, failed);
    return true;
  });
}

/**
 * Run the intake guard chain from `uploaded` (or `flow_error`) and persist where it lands. A
 * receipt missing its retailer, date or total goes to its submitter before any other check.
 * Every write is conditional on the state read here: when another step moved the receipt first,
 * that step stands and the flow writes nothing.
 */
export async function runFullFlow(receiptId: string, actor: Actor | null): Promise<void> {
  const orgId = await getOrgId();
  const row = await receiptRepo.find(receiptId, orgId);
  if (!row || (row.state !== "uploaded" && row.state !== "flow_error")) return;

  const transition = async (event: ReceiptEvent, detail: ReceiptMove["detail"], valueAfter: string) => {
    const move: ReceiptMove = {
      core: CLEARED,
      detail,
      audit: { action: "pipeline_transition", fieldChanged: "state", valueBefore: row.state, valueAfter },
    };
    try {
      if (event !== "routeToSubmitter" || !row.needsReimbursement) return await receiptRepo.move(row, event, move, actor);
      await db.$transaction(async (tx) => {
        await receiptRepo.move(row, event, move, actor, tx);
        await oweConfirmationRequest(tx, row, actor);
      });
      await sendOutcomeNotices([row.id]);
    } catch (err) {
      if (err instanceof ReceiptStateConflictError) return;
      throw err;
    }
  };

  try {
    const total = row.receiptTotalCents;
    const missing = missingDetails(row);
    if (total === null || missing.length > 0) {
      const held = route(runPipeline, row.state, { ...NEUTRAL_CONTEXT, detailsMissing: true });
      await transition(held, { validationNotes: missingDetailsNote(missing) }, `submitter_review (missing ${missing.join(", ")})`);
      return;
    }

    const lineItems = await receiptRepo.listLineItems(receiptId);
    const dupId = await checkDuplicate(row);
    const settings = await getOrgSettings(orgId);
    // A receipt with no lines can balance, but delivery requires at least one line.
    const noLines = lineItems.length === 0;
    const math = receiptMath(lineItems, row, total);
    const valid = !noLines && math.balanced;
    const disagreeing = math.disagreeing.map((i) => disagreementText(lineItems[i], i, asCurrencyCode(row.currency)));
    const { taxReview, ageReview, futureReview, corrected, corrections, ageLimitDays, diffDays } = await reviewFlags(row, settings);

    // QB-linked backfill is already reconciled in QuickBooks: the submitter step is implied and the
    // age gate is waived (historical by definition). Tax, future-dated, math and dedup still apply.
    const isQbLinked = !!row.qbTxnId;

    const context: ReceiptMachineContext = {
      detailsMissing: false,
      isDuplicate: !!dupId,
      mathValid: valid,
      needsReimbursement: row.needsReimbursement,
      cameByEmail: row.intakeSource === "email",
      readByOcr: row.ocrStartedAt !== null,
      submitterReviewed: !!row.reviewedAt || isQbLinked,
      financialApproved: !!row.approvedAt && !needsDollars(row),
      needsFinancialReview: taxReview || futureReview || (ageReview && !isQbLinked) || corrected || isForeign(row),
    };

    const event = route(runPipeline, row.state, context);

    switch (event) {
      case "flagDuplicate":
        await transition(
          event,
          { duplicateFlaggedAt: new Date(), validationNotes: null },
          `duplicate_flagged (suspect: ${dupId})`,
        );
        return;
      case "failValidation":
        await transition(
          event,
          noLines
            ? { validationNotes: "The receipt has no line items. Add at least one line." }
            : disagreeing.length > 0
              ? { validationNotes: `A line's total does not add up. ${disagreeing.join("; ")}.` }
              : { validationNotes: "Line items total does not match the receipt total." },
          noLines
            ? "validation_failed (no line items)"
            : disagreeing.length > 0
              ? `validation_failed (${disagreeing.join("; ")})`
              : "validation_failed (line items total does not match receipt total)",
        );
        return;
      case "routeToSubmitter":
        await transition(event, { validationNotes: null }, "submitter_review");
        return;
      case "routeToFinance": {
        const reasons = [
          taxReview && "tax review required (tax-exempt org with tax > 0)",
          ageReview && `age limit exceeded (${diffDays}d > ${ageLimitDays}d)`,
          futureReview && "future-dated receipt",
          corrected && corrections.map(describeCorrection).join("; "),
          isForeign(row) && `receipt is in ${row.currency}, not US dollars`,
        ]
          .filter(Boolean)
          .join("; ");
        await transition(event, { validationNotes: null }, reasons ? `financial_review (${reasons})` : "financial_review");
        return;
      }
      case "finalize":
        await finalizeReceipt(row, actor);
        return;
      default:
        throw new Error(`RUN_PIPELINE picked '${event}', which the flow does not handle`);
    }
  } catch (err) {
    if (err instanceof ReceiptStateConflictError) return;
    const failed: AuditEntry = { action: "pipeline_failed", fieldChanged: "state", valueBefore: row.state, valueAfter: err instanceof Error ? err.message : String(err) };
    if (!(await recordFlowFailure(row, failed, actor))) throw err;
    await recordFailure(db, receiptId, err);
    throw err;
  }
}
