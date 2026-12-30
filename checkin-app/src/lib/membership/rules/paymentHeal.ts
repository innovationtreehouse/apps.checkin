import type { MembershipPaymentKind, PaymentPlanRequestOutcome, Prisma, RefundSource } from "@/generated/prisma/client";
import type { AuditActor } from "@/lib/auditActor";
import type { PaymentRow } from "@/lib/membership/paymentDrift";
import { jsonField } from "@/lib/membership/rules/jsonField";

const STORE_REFUND_ACTOR = "webhook:shopify-refund";

export type AuditRow = { id: number; timestamp: Date; actorId: number; actorSystem: string | null; oldData: Prisma.JsonValue; newData: Prisma.JsonValue };

export type Settle = { at: Date; kind: MembershipPaymentKind; actor: AuditActor; year: number | null; note: string | null; approval: boolean };

export type RefundRecord = {
    id: number;
    at: Date;
    orderId: string | null;
    paidAt: Date | null;
    actor: AuditActor;
    source: RefundSource;
    reason: string | null;
    kind: MembershipPaymentKind;
    settle: Settle | undefined;
};

export const text = (json: Prisma.JsonValue, key: string) => {
    const value = jsonField(json, key);
    return typeof value === "string" ? value : null;
};

const actorOf = (a: AuditRow): AuditActor => ({ actorId: a.actorId, actorSystem: a.actorSystem });

/** A settle that recorded money: its kind, who recorded it, the year it bought and its note. */
export function settleOf(a: AuditRow): Settle | null {
    const via = jsonField(a.newData, "via");
    if ((via !== "payment" && via !== "manual") || jsonField(a.newData, "noMembershipItem") !== undefined) return null;
    const year = jsonField(a.newData, "appliesToYear");
    return {
        at: a.timestamp,
        kind: via === "payment" ? "STORE_ORDER" : jsonField(a.newData, "grantedYear") !== undefined ? "BOARD_GRANT" : "PLAN_CERTIFIED",
        actor: actorOf(a),
        year: typeof year === "number" ? year : null,
        note: text(a.newData, "certificationNote"),
        approval: jsonField(a.newData, "paymentPlanApproved") === true,
    };
}

/** The application's money history, from its audit rows in order. */
export function historyOf(audits: AuditRow[]) {
    const settles: Settle[] = [];
    const refunds: RefundRecord[] = [];
    for (const a of audits) {
        const settle = settleOf(a);
        if (settle) settles.push(settle);
        if (jsonField(a.newData, "refundRecorded") !== true) continue;
        const orderId = text(a.oldData, "shopifyOrderId");
        const paidAt = text(a.oldData, "paidAt");
        const before = settles.at(-1);
        refunds.push({
            id: a.id,
            at: a.timestamp,
            orderId,
            paidAt: paidAt === null ? null : new Date(paidAt),
            actor: actorOf(a),
            source: a.actorSystem === STORE_REFUND_ACTOR ? "STORE" : "BOARD",
            reason: text(a.newData, "reason"),
            kind: before?.kind ?? (orderId === null ? "PLAN_CERTIFIED" : "STORE_ORDER"),
            settle: before,
        });
    }
    return { settles, refunds };
}

export const sameTime = (a: Date | null, b: Date | null) => (a?.getTime() ?? null) === (b?.getTime() ?? null);

/** Whether an audit row ended a plan request: a decision, a refund, a cleared flag, or a move off the payment step. */
function endsRequest(a: AuditRow): boolean {
    const status = jsonField(a.newData, "status");
    return jsonField(a.newData, "paymentPlanApproved") === true || jsonField(a.newData, "paymentPlanDenied") === true
        || jsonField(a.newData, "refundRecorded") === true || jsonField(a.newData, "isPaymentPlanRequested") === false
        || (typeof status === "string" && status !== "PENDING_PAYMENT");
}

function outcomeOf(a: AuditRow): PaymentPlanRequestOutcome {
    if (jsonField(a.newData, "paymentPlanApproved") === true) return "APPROVED";
    return jsonField(a.newData, "paymentPlanDenied") === true ? "REFUSED" : "WITHDRAWN";
}

/**
 * The recorded refund the paying row is missing: when the application's only unrefunded
 * paying row was recorded at another time than the application's payment, the first refund
 * of a payment made at the row's time, or of the row's order. Null when there is none.
 */
export function refundToRecord(
    unrefundedPaying: readonly Pick<PaymentRow, "recordedAt" | "shopifyOrderId">[], paidAt: Date | null, refunds: readonly RefundRecord[],
): RefundRecord | null {
    if (unrefundedPaying.length !== 1) return null;
    const [row] = unrefundedPaying;
    if (sameTime(row.recordedAt, paidAt)) return null;
    return refunds.find((r) => sameTime(r.paidAt, row.recordedAt) || (row.shopifyOrderId !== null && r.orderId === row.shopifyOrderId)) ?? null;
}

/** How a plan request ended; `decidedBy` is null when no audit row says who ended it. */
export type RequestClosing = { outcome: PaymentPlanRequestOutcome; decidedBy: AuditActor | null; decidedAt: Date; reason: string | null };

/**
 * How an open request the application no longer asks for ended: by the latest approval or
 * refusal since it opened, else withdrawn by the first row that ended it, else withdrawn
 * now. A decision up to `lastClosedAt` belongs to an earlier request.
 */
export function requestClosing(audits: readonly AuditRow[], requestedAt: Date, lastClosedAt: Date | null, now: Date): RequestClosing {
    const since = audits.filter((a) => a.timestamp >= requestedAt && (lastClosedAt === null || a.timestamp > lastClosedAt));
    const decision = since.filter((a) => outcomeOf(a) !== "WITHDRAWN").at(-1);
    const ended = decision ?? since.find(endsRequest);
    const outcome = decision ? outcomeOf(decision) : "WITHDRAWN";
    return {
        outcome,
        decidedBy: ended ? actorOf(ended) : null,
        decidedAt: ended?.timestamp ?? now,
        reason: outcome === "APPROVED" && decision ? text(decision.newData, "certificationNote") : null,
    };
}

/** A payment row as the link of an unlinked pair reads it. */
export type LinkablePayment = Pick<PaymentRow, "id" | "kind" | "paying" | "planRequestId" | "refundSource" | "membershipYear">;

/** An approved plan request as the link of an unlinked pair reads it. */
export type LinkableRequest = { id: number; year: number };

/**
 * The certified payment and approved request to link on one application: its only
 * certified payment with no request, while paying and unrefunded, and its only approved
 * request no payment row names, when the request is for the year the payment bought.
 * Null for any other shape.
 */
export function unlinkedPair(
    payments: readonly LinkablePayment[], approved: readonly LinkableRequest[], namedIds: ReadonlySet<number>,
): { paymentId: number; requestId: number } | null {
    const certified = payments.filter((p) => p.kind === "PLAN_CERTIFIED" && p.planRequestId === null);
    const unnamed = approved.filter((r) => !namedIds.has(r.id));
    if (certified.length !== 1 || unnamed.length !== 1) return null;
    const [row] = certified;
    const [request] = unnamed;
    if (!row.paying || row.refundSource !== null || row.membershipYear !== request.year) return null;
    return { paymentId: row.id, requestId: request.id };
}
