import { logger } from "@/lib/logger";
import { ApiResponseError, handler } from "@/security/handler";
import prisma from "@/lib/prisma";
import { personActor, recordAudit } from "@/lib/auditActor";
import type { TxClient } from "@/lib/db-client";
import * as mirror from "@/lib/shopifyRead/client";
import { recordPaymentException, type PaymentExceptionNotice } from "@/lib/finance/reconcile/exceptions";
import { enqueueBoardPaymentException } from "@/lib/membership/boardAlerts";
import { deliverOutbox } from "@/lib/emailOutbox";
import { isPrismaError } from "@/lib/prismaUniqueViolation";
import { isPaid } from "@/lib/finance/reconcile/orderStatus";
import { explain } from "@/lib/finance/reconcile/reasons";

/**
 * POST /api/finance-ops/s-read/match-audit/track — promote ONE match-audit gap
 * row (MatchAuditPanel's "Track" button) to a tracked PaymentException. Human-
 * per-row only: nothing here is auto-raised.
 *
 * Same board gate + mirror-503 shape as the sibling GET — the panel
 * that surfaces these rows is itself mirror-gated (its GET 503s when unwired),
 * so a track request only ever reaches here after a successful audit.
 *
 * The gap predicate is re-run server-side from the raw Prisma columns (status,
 * kind, shopifyOrderId, manualPaymentById, wasOrgMemberAtApproval, mirror presence)
 * — NEVER from a bucket enum value — so a stale panel (a row already
 * activated/manually-paid/refunded/scholarship-approved since the audit ran)
 * cannot mint an exception. This keeps the route independent of whatever
 * bucket set matchAudit.ts happens to have (see that file's P2 buckets):
 * the only gaps this route ever promotes are the ones that re-derive true
 * below, regardless of bucket name. The exception KIND is chosen from the
 * re-derived state, not the bucket: a recorded-but-absent order is
 * PAYMENT_UNVERIFIABLE (payment on record, unverifiable), a missing order is
 * ACTIVE_WITHOUT_PAYMENT (no payment on record), an unclaimed paid order is
 * UNMATCHED_ORDER.
 */

export type TrackBody =
    | { kind: "order"; shopifyOrderId: string }
    | { kind: "membership"; processId: number }
    | { kind: "enrollment"; programId: number; personId: number };

function parseTrackBody(raw: unknown): TrackBody | null {
    if (!raw || typeof raw !== "object") return null;
    const b = raw as Record<string, unknown>;
    if (b.kind === "order") {
        return typeof b.shopifyOrderId === "string" && b.shopifyOrderId
            ? { kind: "order", shopifyOrderId: b.shopifyOrderId }
            : null;
    }
    if (b.kind === "membership") {
        const processId = parseInt(b.processId as string, 10);
        return Number.isNaN(processId) ? null : { kind: "membership", processId };
    }
    if (b.kind === "enrollment") {
        const programId = parseInt(b.programId as string, 10);
        const personId = parseInt(b.personId as string, 10);
        return Number.isNaN(programId) || Number.isNaN(personId) ? null : { kind: "enrollment", programId, personId };
    }
    return null;
}

async function trackOrder(tx: TxClient, shopifyOrderId: string): Promise<PaymentExceptionNotice | null> {
    // Staleness guards — the since-resolved cases for a paid-unclaimed order are:
    // it got activated, or it got refunded/cancelled.
    const [order] = await mirror.ordersByLegacyIds([shopifyOrderId]);
    if (!order) throw new ApiResponseError(409, "Order not found in the mirror");
    if (!isPaid(order)) throw new ApiResponseError(409, "Order is no longer paid — refunded or cancelled since the audit");
    // Since-activated: a non-archived membership process or ANY enrollment now carries this order.
    // ponytail: skip the variant re-check here — the panel only surfaces variant-matched
    // orders and the caller is board-gated, so re-deriving the whole membership+program
    // variant set per click (a second sweep) buys only defense against a forged id, not
    // against the real "since-resolved" cases (activated / refunded), which the checks
    // here cover. Add the variant intersection if a non-board surface ever calls this.
    const claimedProc = await tx.orgMembershipProcess.findFirst({
        where: { shopifyOrderId, status: { not: "ARCHIVED" } },
        select: { id: true },
    });
    const claimedEnroll = await tx.programParticipant.findFirst({
        where: { shopifyOrderId },
        select: { programId: true },
    });
    if (claimedProc || claimedEnroll) throw new ApiResponseError(409, "Order has since been claimed by an activation");
    return recordPaymentException(tx, "UNMATCHED_ORDER", { shopifyOrderId, reopen: true, reason: await explain({ cause: "flagged_from_audit" }) });
}

const NO_PAYMENT_ON_RECORD = "Active with no store order and no Board-recorded payment on record.";
const unverifiable = (orderId: string) => `The app records order ${orderId} as the payment, but the Shopify copy does not hold that order.`;

async function trackMembership(tx: TxClient, processId: number): Promise<PaymentExceptionNotice | null> {
    const p = await tx.orgMembershipProcess.findUnique({
        where: { id: processId },
        select: { status: true, kind: true, shopifyOrderId: true, manualPaymentById: true },
    });
    if (!p) throw new ApiResponseError(404, "Membership process not found");
    // Only the population the audit sweeps: ACTIVE/PENDING_BG_CLEARANCE, INITIAL/RENEWAL.
    const swept = (p.status === "ACTIVE" || p.status === "PENDING_BG_CLEARANCE") && (p.kind === "INITIAL" || p.kind === "RENEWAL");
    if (!swept) throw new ApiResponseError(409, "Not an active membership activation");
    // Two distinct gaps, two distinct kinds: an order recorded-but-absent from the
    // mirror is PAYMENT_UNVERIFIABLE (a payment IS on record, just unverifiable);
    // no order at all is ACTIVE_WITHOUT_PAYMENT (no payment on record).
    if (p.shopifyOrderId) {
        if ((await mirror.orderLegacyIdsPresent([p.shopifyOrderId])).has(p.shopifyOrderId)) {
            throw new ApiResponseError(409, "Membership is no longer a gap (its order is now in the mirror)");
        }
        return recordPaymentException(tx, "PAYMENT_UNVERIFIABLE", { processId, reason: unverifiable(p.shopifyOrderId) });
    }
    if (p.manualPaymentById != null) throw new ApiResponseError(409, "Membership is no longer a gap (payment recorded manually since the audit)");
    // ponytail: for the null-order kinds the @@unique(kind, shopifyOrderId) index does
    // NOT dedup (NULLs are distinct — no NULLS NOT DISTINCT), so two *concurrent*
    // clicks on the same row could create two ACTIVE_WITHOUT_PAYMENT rows.
    // recordPaymentException's app-level findFirst guards the real case (sequential
    // human clicks). Ceiling: a partial unique index with NULLS NOT DISTINCT would
    // close the race — deferred, it needs a migration and P3 ships none.
    return recordPaymentException(tx, "ACTIVE_WITHOUT_PAYMENT", { processId, reason: NO_PAYMENT_ON_RECORD });
}

async function trackEnrollment(tx: TxClient, programId: number, personId: number): Promise<PaymentExceptionNotice | null> {
    const e = await tx.programParticipant.findUnique({
        where: { programId_personId: { programId, personId } }, // @@id([programId, personId]) — schema.prisma
        select: { status: true, shopifyOrderId: true, wasOrgMemberAtApproval: true },
    });
    if (!e) throw new ApiResponseError(404, "Enrollment not found");
    if (e.status !== "ACTIVE") throw new ApiResponseError(409, "Not an active enrollment"); // audit sweeps status ACTIVE only
    // Same split as trackMembership: recorded-but-absent order → PAYMENT_UNVERIFIABLE
    // (payment on record, unverifiable); no order → ACTIVE_WITHOUT_PAYMENT.
    if (e.shopifyOrderId) {
        if ((await mirror.orderLegacyIdsPresent([e.shopifyOrderId])).has(e.shopifyOrderId)) {
            throw new ApiResponseError(409, "Enrollment is no longer a gap (its order is now in the mirror)");
        }
        return recordPaymentException(tx, "PAYMENT_UNVERIFIABLE", { programId, personId, reason: unverifiable(e.shopifyOrderId) });
    }
    if (e.wasOrgMemberAtApproval != null) throw new ApiResponseError(409, "Enrollment is no longer a gap (scholarship-approved since the audit)");
    // ponytail: for the null-order kinds the @@unique(kind, shopifyOrderId) index does
    // NOT dedup (NULLs are distinct — no NULLS NOT DISTINCT), so two *concurrent*
    // clicks on the same row could create two ACTIVE_WITHOUT_PAYMENT rows.
    // recordPaymentException's app-level findFirst guards the real case (sequential
    // human clicks). Ceiling: a partial unique index with NULLS NOT DISTINCT would
    // close the race — deferred, it needs a migration and P3 ships none.
    return recordPaymentException(tx, "ACTIVE_WITHOUT_PAYMENT", { programId, personId, reason: NO_PAYMENT_ON_RECORD });
}

export const POST = handler(
    "POST /api/finance-ops/s-read/match-audit/track",
    async ({ req, auth }) => {
        if (auth.type !== "session") throw new ApiResponseError(401, "Unauthorized");
        if (!mirror.isConfigured()) {
            throw new ApiResponseError(503, "The Shopify mirror is not wired in this environment");
        }

        let raw: unknown;
        try {
            raw = await req.json();
        } catch {
            throw new ApiResponseError(400, "Invalid JSON");
        }
        const body = parseTrackBody(raw);
        if (!body) throw new ApiResponseError(400, "Invalid track request body");

        // The decision is audited with its actor; the row points at the gap, not
        // the PaymentException, which dedup may have left unchanged.
        const audit = (tx: TxClient) =>
            recordAudit(tx, personActor(auth.user.id), {
                action: "CREATE",
                tableName: "MATCH_AUDIT_TRACK",
                affectedEntityId: 0,
                newData: body,
            });
        try {
            let emails: number[];
            try {
                emails = await prisma.$transaction(async (tx) => {
                    const raised =
                        body.kind === "order" ? await trackOrder(tx, body.shopifyOrderId)
                        : body.kind === "membership" ? await trackMembership(tx, body.processId)
                        : await trackEnrollment(tx, body.programId, body.personId);
                    await audit(tx);
                    return raised ? enqueueBoardPaymentException(tx, raised.kind, raised.severity, raised.exceptionId) : [];
                });
            } catch (error) {
                if (body.kind !== "order" || !isPrismaError(error, "P2002")) throw error;
                // A concurrent click created this order's exception first; this click is tracked by it.
                const existing = await prisma.paymentException.findFirst({
                    where: { kind: "UNMATCHED_ORDER", shopifyOrderId: body.shopifyOrderId, personId: null },
                    select: { id: true },
                });
                if (!existing) throw error;
                await prisma.$transaction(audit);
                emails = [];
            }
            await deliverOutbox(emails);
        } catch (error) {
            if (error instanceof ApiResponseError) throw error;
            logger.error("Failed to track match-audit gap:", error);
            throw new ApiResponseError(500, "Failed to track the gap");
        }
        return { MatchAuditTrackResult: { tracked: true } };
    },
);
