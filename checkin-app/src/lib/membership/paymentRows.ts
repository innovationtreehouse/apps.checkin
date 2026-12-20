import type { MembershipPaymentKind, PaymentPlanRequestOutcome, RefundSource, ScholarshipRequestKind } from "@/generated/prisma/client";
import type { TxClient } from "@/lib/db-client";
import type { AuditActor } from "@/lib/auditActor";

/*
 * The MembershipPayment and PaymentPlanRequest rows, written beside the application's
 * money columns and plan flags. Each caller writes the application first, then calls
 * these in the same transaction. Nothing reads the rows yet.
 *
 * Lock order: OrgMembership → OrgMembershipProcess → PaymentPlanRequest → MembershipPayment
 * → the order's reversal lock.
 */

/** The actor's person id while that person exists; null for a system actor or a merged-away person. */
export async function livePersonId(tx: TxClient, actor: AuditActor | number | null | undefined): Promise<number | null> {
    const id = typeof actor === "object" && actor !== null ? actor.actorId : actor;
    if (!id) return null;
    const person = await tx.person.findUnique({ where: { id }, select: { id: true } });
    return person?.id ?? null;
}

/** The application's open plan request rows FOR UPDATE, by ascending id. */
export async function lockOpenPlanRequests(tx: TxClient, processId: number): Promise<void> {
    await tx.$queryRaw`SELECT id FROM "PaymentPlanRequest" WHERE "processId" = ${processId} AND outcome IS NULL ORDER BY id FOR UPDATE`;
}

/** The application's payment rows FOR UPDATE, by ascending id. */
export async function lockPaymentRows(tx: TxClient, processId: number): Promise<void> {
    await tx.$queryRaw`SELECT id FROM "MembershipPayment" WHERE "processId" = ${processId} ORDER BY id FOR UPDATE`;
}

/** The payment row recorded for a store order, on any application, in any state. */
export function paymentRowForOrder(tx: TxClient, shopifyOrderId: string) {
    return tx.membershipPayment.findFirst({
        where: { shopifyOrderId },
        orderBy: { id: "asc" },
        select: { id: true, processId: true, paying: true, refundOwedAt: true },
    });
}

type PayingRow = {
    processId: number;
    kind: MembershipPaymentKind;
    shopifyOrderId: string | null;
    membershipYear: number;
    recordedAt: Date;
    recordedBy: AuditActor | null;
    certificationNote: string | null;
    planRequestId: number | null;
};

/** Records the payment that pays its application. */
export async function recordPayingRow(tx: TxClient, row: PayingRow): Promise<void> {
    await tx.membershipPayment.create({
        data: {
            processId: row.processId,
            kind: row.kind,
            shopifyOrderId: row.kind === "STORE_ORDER" ? row.shopifyOrderId : null,
            membershipYear: row.membershipYear,
            recordedAt: row.recordedAt,
            recordedById: await livePersonId(tx, row.recordedBy),
            certificationNote: row.certificationNote,
            planRequestId: row.planRequestId,
            paying: true,
        },
    });
}

type NonPayingRow = { processId: number; shopifyOrderId: string; membershipYear: number; recordedAt: Date; refundOwedAt: Date | null };

/**
 * Records a store order that does not pay its application: a duplicate, or money owed
 * back. Returns false when the order already has a row.
 */
export async function recordNonPayingRow(tx: TxClient, row: NonPayingRow): Promise<boolean> {
    if (await paymentRowForOrder(tx, row.shopifyOrderId)) return false;
    await tx.membershipPayment.create({
        data: {
            processId: row.processId,
            kind: "STORE_ORDER",
            shopifyOrderId: row.shopifyOrderId,
            membershipYear: row.membershipYear,
            recordedAt: row.recordedAt,
            paying: false,
            refundOwedAt: row.refundOwedAt,
        },
    });
    return true;
}

type Refund = { refundedAt: Date; refundedBy: AuditActor; refundSource: RefundSource; refundReason: string | null };

/**
 * Records a refund on the application's unrefunded paying row, which then owes nothing. Returns false when it has
 * none: a payment old code recorded during a deploy, which the drift heal fills in.
 */
export async function refundPayingRow(tx: TxClient, processId: number, refund: Refund): Promise<boolean> {
    const { count } = await tx.membershipPayment.updateMany({
        where: { processId, paying: true, refundSource: null },
        data: {
            refundedAt: refund.refundedAt,
            refundedById: await livePersonId(tx, refund.refundedBy),
            refundSource: refund.refundSource,
            refundReason: refund.refundReason,
            refundOwedAt: null,
        },
    });
    return count > 0;
}

type RefundedRow = {
    processId: number;
    kind: MembershipPaymentKind;
    shopifyOrderId: string | null;
    membershipYear: number | null;
    recordedAt: Date | null;
    recordedBy: AuditActor | null;
    certificationNote: string | null;
    /** The recorded refund, or null for an order refunded at a time nobody recorded. */
    refund: Refund | null;
};

/** Records a payment that once paid its application and is already refunded. */
export async function recordRefundedRow(tx: TxClient, row: RefundedRow): Promise<void> {
    await tx.membershipPayment.create({
        data: {
            processId: row.processId,
            kind: row.kind,
            shopifyOrderId: row.shopifyOrderId,
            membershipYear: row.membershipYear,
            recordedAt: row.recordedAt,
            recordedById: await livePersonId(tx, row.recordedBy),
            certificationNote: row.certificationNote,
            paying: true,
            ...(row.refund === null
                ? { refundSource: "UNKNOWN" as const }
                : {
                    refundedAt: row.refund.refundedAt,
                    refundedById: await livePersonId(tx, row.refund.refundedBy),
                    refundSource: row.refund.refundSource,
                    refundReason: row.refund.refundReason,
                }),
        },
    });
}

/**
 * Makes the application's unrefunded non-paying row for `shopifyOrderId` its paying row,
 * recorded at `recordedAt`, when it has no unrefunded paying row. Returns false when it has
 * one or the order has no such row.
 */
export async function promoteToPayingRow(tx: TxClient, processId: number, shopifyOrderId: string, recordedAt: Date, refundOwedAt: Date | null): Promise<boolean> {
    if (await tx.membershipPayment.count({ where: { processId, paying: true, refundSource: null } }) > 0) return false;
    const { count } = await tx.membershipPayment.updateMany({
        where: { processId, shopifyOrderId, paying: false, refundSource: null },
        data: { paying: true, recordedAt, refundOwedAt },
    });
    return count > 0;
}

/** Sets when the application's unrefunded paying row became owed back. */
export async function markPayingRowRefundOwed(tx: TxClient, processId: number, refundOwedAt: Date): Promise<void> {
    await tx.membershipPayment.updateMany({ where: { processId, paying: true, refundSource: null, refundOwedAt: null }, data: { refundOwedAt } });
}

type NewRequest = { processId: number; kind: ScholarshipRequestKind | null; year: number; requestedById: number | null; requestedAt: Date };

/** Opens a plan request for an application that has none open. */
export async function openPlanRequest(tx: TxClient, request: NewRequest): Promise<void> {
    await tx.paymentPlanRequest.create({
        data: {
            processId: request.processId,
            kind: request.kind,
            year: request.year,
            requestedById: await livePersonId(tx, request.requestedById),
            requestedAt: request.requestedAt,
        },
    });
}

/** Sets the kind of the application's open plan request. */
export async function changePlanRequestKind(tx: TxClient, processId: number, kind: ScholarshipRequestKind): Promise<void> {
    await tx.paymentPlanRequest.updateMany({ where: { processId, outcome: null }, data: { kind } });
}

type Decision = { decidedBy: AuditActor | number | null; decidedAt: Date; reason: string | null };

/**
 * Closes the application's open plan request with `outcome`. Returns its id, or null
 * when none was open: a request old code opened during a deploy, which the drift heal fills in.
 */
export async function closePlanRequest(tx: TxClient, processId: number, outcome: PaymentPlanRequestOutcome, decision: Decision): Promise<number | null> {
    const open = await tx.paymentPlanRequest.findFirst({ where: { processId, outcome: null }, orderBy: { id: "desc" }, select: { id: true } });
    if (!open) return null;
    await tx.paymentPlanRequest.updateMany({
        where: { processId, outcome: null },
        data: { outcome, decidedById: await livePersonId(tx, decision.decidedBy), decidedAt: decision.decidedAt, reason: decision.reason },
    });
    return open.id;
}
