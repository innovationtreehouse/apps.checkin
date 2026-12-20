import type { MembershipPaymentKind, PaymentPlanRequestOutcome, Prisma, RefundSource } from "@/generated/prisma/client";
import prisma from "@/lib/prisma";
import type { DbClient, TxClient } from "@/lib/db-client";
import { logger } from "@/lib/logger";
import { recordAudit, systemActor, type AuditActor } from "@/lib/auditActor";
import { lockOrderReversal } from "@/lib/finance/reconcile/exceptions";
import { jsonField } from "@/lib/membership/checkStanding";
import { healOwners, lockHealOwner, type HealOwner } from "@/lib/membership/healOwners";
import { scanPaymentDrift, type PaymentFinding, type PaymentRow } from "@/lib/membership/paymentDrift";
import { writtenSince } from "@/lib/membership/signingDrift";
import {
    changePlanRequestKind, closePlanRequest, lockOpenPlanRequests, lockPaymentRows, markPayingRowRefundOwed, openPlanRequest,
    paymentRowForOrder, promoteToPayingRow, recordPayingRow, recordRefundedRow, refundPayingRow,
} from "@/lib/membership/paymentRows";
import { IN_FLIGHT_MS, RECONCILE_ACTOR } from "@/lib/membership/trackDrift";
import type { PaymentDriftClass } from "@/lib/lifecycleDriftClasses";

/*
 * Heals each application's payment and plan-request rows against the money columns and
 * plan flags old code wrote, in a fixed order: an old-code refund of the paying row, the
 * paying row's refund-owed time, the backfill's refund and leftover-order rules, promotion
 * of the order old code made the payment, missing rows, an open request old code ended,
 * and the request's kind. An application with a row the Board must settle is left alone.
 * The backfill's refund and leftover-order rules also run, on every run, for applications
 * the report does not flag: a refund old code recorded on an unrecorded payment changes
 * nothing the report compares. Before all of these, and even on an application the Board
 * must settle, a certified payment and an approved request with no link between them are
 * linked when each is the only one of its kind on the application.
 */

const ACTOR = systemActor(RECONCILE_ACTOR);
const STORE_REFUND_ACTOR = "webhook:shopify-refund";

const HEALED: ReadonlySet<PaymentDriftClass> = new Set(["payment-paid-at", "payment-refund-owed-at", "payment-plan-request"]);
/** Classes the link of a certified payment to its approved request clears. */
const LINKED: ReadonlySet<PaymentDriftClass> = new Set(["payment-grant-as-certified", "payment-approval-unlinked"]);
const BOARD_SETTLES: ReadonlySet<PaymentDriftClass | "info-settle-in-flight"> = new Set([
    "payment-order-on-two-rows", "payment-missing-year-or-time", "payment-grant-as-certified", "payment-two-paying-rows",
]);

export type PaymentHealSummary = {
    /** Applications healed, by the class each heal fixed. */
    healed: Partial<Record<PaymentDriftClass, number>>;
    /** Refunded rows recorded by the backfill's refund and leftover-order rules. */
    refundRows: number;
    /** Each application of an owner whose heal threw, found by the report or the refund rules: left as it was, for Problems. */
    failed: { processId: number; status: string }[];
};

const isHealed = (f: PaymentFinding): f is PaymentFinding & { cls: PaymentDriftClass } => f.cls !== "info-settle-in-flight" && HEALED.has(f.cls);
const isLinked = (f: PaymentFinding): f is PaymentFinding & { cls: PaymentDriftClass } => f.cls !== "info-settle-in-flight" && LINKED.has(f.cls);
const isCleared = (f: PaymentFinding): f is PaymentFinding & { cls: PaymentDriftClass } => isHealed(f) || isLinked(f);

/** Applications with a finding the link may clear, by ascending id. */
const linkCandidates = (findings: PaymentFinding[]) => [...new Set(findings.filter(isLinked).flatMap((f) => f.processIds))].sort((a, b) => a - b);

/** Applications the findings name that have a row the Board must settle. */
const boardHeld = (findings: PaymentFinding[]) => new Set(findings.filter((f) => BOARD_SETTLES.has(f.cls)).flatMap((f) => f.processIds));

/**
 * Heals every application the report finds out of step with its rows, one household per
 * transaction. One that throws is logged and returned in `failed`; the rest carry on.
 */
export async function healPaymentDrift(now: Date = new Date()): Promise<PaymentHealSummary> {
    const findings = await scanPaymentDrift(prisma, now);
    const held = boardHeld(findings);
    const flagged = findings.filter((f) => isHealed(f) && !f.processIds.some((id) => held.has(id)));
    const unrecorded = await unrecordedRefunds(prisma, now);
    const summary: PaymentHealSummary = { healed: {}, refundRows: 0, failed: [] };
    const owners = await healOwners([...flagged.flatMap((f) => f.processIds), ...unrecorded.filter((id) => !held.has(id)), ...linkCandidates(findings)]);
    for (const owner of owners) {
        try {
            const { classes, refundRows } = await healOwner(owner, held, now);
            for (const cls of classes) summary.healed[cls] = (summary.healed[cls] ?? 0) + 1;
            summary.refundRows += refundRows;
        } catch (error) {
            logger.error(`[lifecycle-reconcile] payment heal failed for processes ${owner.processIds.join(", ")}:`, error);
            const rows = await prisma.orgMembershipProcess.findMany({ where: { id: { in: owner.processIds } }, select: { id: true, status: true } });
            summary.failed.push(...rows.map((r) => ({ processId: r.id, status: r.status })));
        }
    }
    return summary;
}

/**
 * Applications with a recorded refund, or an order left on them unpaid, that no payment
 * row records yet; an application written in the last `IN_FLIGHT_MS` is left for a later run.
 */
async function unrecordedRefunds(db: DbClient, now: Date, processIds?: number[]): Promise<number[]> {
    const refunds = await db.auditLog.findMany({
        where: {
            tableName: "OrgMembershipProcess", newData: { path: ["refundRecorded"], equals: true },
            ...(processIds === undefined ? {} : { affectedEntityId: { in: processIds } }),
        },
        select: { affectedEntityId: true, oldData: true },
    });
    const slots = await db.orgMembershipProcess.findMany({
        where: { kind: { in: ["INITIAL", "RENEWAL"] }, paidAt: null, shopifyOrderId: { not: null }, ...(processIds === undefined ? {} : { id: { in: processIds } }) },
        select: { id: true, shopifyOrderId: true },
    });
    const wanted = [
        ...refunds.map((r) => ({ processId: r.affectedEntityId, order: text(r.oldData, "shopifyOrderId"), paidAt: text(r.oldData, "paidAt") })),
        ...slots.map((s) => ({ processId: s.id, order: s.shopifyOrderId, paidAt: null })),
    ];
    const orders = wanted.flatMap((w) => (w.order === null ? [] : [w.order]));
    const recorded = new Set((await db.membershipPayment.findMany({ where: { shopifyOrderId: { in: orders } }, select: { shopifyOrderId: true } })).map((p) => p.shopifyOrderId));
    const manual = wanted.filter((w) => w.order === null).map((w) => w.processId);
    const refunded = await db.membershipPayment.findMany({
        where: { processId: { in: manual }, shopifyOrderId: null, refundSource: { not: null } },
        select: { processId: true, recordedAt: true },
    });
    const manualKey = (processId: number, at: number | null) => `${processId}|${at}`;
    const refundedManual = new Set(refunded.map((p) => manualKey(p.processId, p.recordedAt?.getTime() ?? null)));
    const missing = wanted.filter((w) => (w.order !== null
        ? !recorded.has(w.order)
        : !refundedManual.has(manualKey(w.processId, w.paidAt === null ? null : new Date(w.paidAt).getTime()))));
    const recent = (await writtenSince(db, new Date(now.getTime() - IN_FLIGHT_MS))).processes;
    return [...new Set(missing.map((w) => w.processId))].filter((id) => !recent.has(id));
}

const REFUND_ROW_STEPS: ReadonlySet<string> = new Set(["refunded-row", "leftover-order"]);

/** Heals one household's applications under its locks: the classes healed, one per application and class, and the refunded rows recorded. */
async function healOwner(owner: HealOwner, held: Set<number>, now: Date): Promise<{ classes: PaymentDriftClass[]; refundRows: number }> {
    return prisma.$transaction(async (tx) => {
        const { ids } = await lockHealOwner(tx, owner);
        // Re-read under the locks: only what the report still finds is healed.
        const before = await scanPaymentDrift(tx, now, ids);
        const writes = new Map<number, Prisma.InputJsonObject[]>();
        for (const id of linkCandidates(before)) {
            await lockOpenPlanRequests(tx, id);
            await lockPaymentRows(tx, id);
            const link = await linkUnlinkedPair(tx, id);
            if (link) writes.set(id, [link]);
        }
        // A link takes no Board hold off until the next run's report.
        const found = writes.size === 0 ? before : await scanPaymentDrift(tx, now, ids);
        const heldHere = new Set([...held, ...boardHeld(found)]);
        const flagged = [...found.filter(isHealed).flatMap((f) => f.processIds), ...await unrecordedRefunds(tx, now, ids)];
        const due = [...new Set(flagged)].filter((id) => !heldHere.has(id)).sort((a, b) => a - b);
        for (const id of due) {
            await lockOpenPlanRequests(tx, id);
            await lockPaymentRows(tx, id);
        }

        for (const id of due) writes.set(id, [...(writes.get(id) ?? []), ...await healApplication(tx, id, now)]);

        const identity = (f: PaymentFinding) => `${f.key}|${f.cls}`;
        const left = new Set((await scanPaymentDrift(tx, now, ids)).map(identity));
        const classes: PaymentDriftClass[] = [];
        let refundRows = 0;
        for (const id of [...writes.keys()].sort((a, b) => a - b)) {
            const fixed = [...new Set(before.filter(isCleared).filter((f) => f.processIds.includes(id) && !left.has(identity(f))).map((f) => f.cls))];
            const done = writes.get(id) ?? [];
            if (done.length === 0) continue;
            await recordAudit(tx, ACTOR, { action: "EDIT", tableName: "OrgMembershipProcess", affectedEntityId: id, newData: { healed: fixed, writes: done } });
            classes.push(...fixed);
            refundRows += done.filter((w) => typeof w.step === "string" && REFUND_ROW_STEPS.has(w.step)).length;
        }
        return { classes, refundRows };
    });
}

type AuditRow = { id: number; timestamp: Date; actorId: number; actorSystem: string | null; oldData: Prisma.JsonValue; newData: Prisma.JsonValue };

type Settle = { at: Date; kind: MembershipPaymentKind; actor: AuditActor; year: number | null; note: string | null; approval: boolean };

type RefundRecord = {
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

const text = (json: Prisma.JsonValue, key: string) => {
    const value = jsonField(json, key);
    return typeof value === "string" ? value : null;
};

const actorOf = (a: AuditRow): AuditActor => ({ actorId: a.actorId, actorSystem: a.actorSystem });

/** A settle that recorded money: its kind, who recorded it, the year it bought and its note. */
function settleOf(a: AuditRow): Settle | null {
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
function historyOf(audits: AuditRow[]) {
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

const sameTime = (a: Date | null, b: Date | null) => (a?.getTime() ?? null) === (b?.getTime() ?? null);

const iso = (d: Date | null) => d?.toISOString() ?? null;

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

/** Runs the ordered heal over one application and returns what it wrote. */
async function healApplication(tx: TxClient, id: number, now: Date): Promise<Prisma.InputJsonObject[]> {
    const app = await tx.orgMembershipProcess.findUniqueOrThrow({
        where: { id },
        select: {
            status: true, membershipYear: true, appliesToYear: true, paidAt: true, refundOwedAt: true, shopifyOrderId: true, certificationNote: true,
            isPaymentPlanRequested: true, paymentPlanYear: true, scholarshipRequestKind: true, stageEnteredAt: true, createdAt: true,
        },
    });
    const audits: AuditRow[] = await tx.auditLog.findMany({
        where: { tableName: "OrgMembershipProcess", affectedEntityId: id, OR: [{ actorSystem: null }, { actorSystem: { not: RECONCILE_ACTOR } }] },
        orderBy: { id: "asc" },
        select: { id: true, timestamp: true, actorId: true, actorSystem: true, oldData: true, newData: true },
    });
    const { settles, refunds } = historyOf(audits);
    const lastSettle = settles.at(-1);
    const payingKind: MembershipPaymentKind = lastSettle?.kind ?? (app.shopifyOrderId !== null ? "STORE_ORDER" : "PLAN_CERTIFIED");
    const owedOpen = app.status === "ARCHIVED" ? null : app.refundOwedAt;
    const writes: Prisma.InputJsonObject[] = [];
    const rows = () => tx.membershipPayment.findMany({ where: { processId: id }, orderBy: { id: "asc" } });
    const unrefundedPaying = async () => (await rows()).filter((p) => p.paying && p.refundSource === null);

    // 1. A refund old code recorded on the application alone.
    const paying = await unrefundedPaying();
    if (paying.length === 1 && !sameTime(paying[0].recordedAt, app.paidAt)) {
        const row = paying[0];
        const refund = refunds.find((r) => sameTime(r.paidAt, row.recordedAt) || (row.shopifyOrderId !== null && r.orderId === row.shopifyOrderId));
        if (refund && await refundPayingRow(tx, id, { refundedAt: refund.at, refundedBy: refund.actor, refundSource: refund.source, refundReason: refund.reason })) {
            writes.push({ step: "refund-paying-row", payment: row.id, refundedAt: refund.at.toISOString() });
        }
    }

    // 2. The paying row owes back what the open application owes.
    const owing = await unrefundedPaying();
    if (owedOpen !== null && owing.length === 1 && owing[0].refundOwedAt === null) {
        await markPayingRowRefundOwed(tx, id, owedOpen);
        writes.push({ step: "paying-row-refund-owed", payment: owing[0].id, refundOwedAt: owedOpen.toISOString() });
    }

    // 3. The backfill's rules: a recorded refund with no row, and an order left on the application with none.
    for (const refund of refunds) {
        if (refund.kind === "STORE_ORDER" && refund.orderId !== null) {
            if (refunds.find((r) => r.kind === "STORE_ORDER" && r.orderId === refund.orderId) !== refund) continue;
            await lockOrderReversal(tx, refund.orderId);
            if (await paymentRowForOrder(tx, refund.orderId)) continue;
        } else if ((await rows()).some((p) => p.shopifyOrderId === null && p.refundSource !== null && sameTime(p.recordedAt, refund.paidAt))) {
            continue;
        }
        const manual = refund.kind !== "STORE_ORDER";
        await recordRefundedRow(tx, {
            processId: id,
            kind: refund.kind,
            shopifyOrderId: manual ? null : refund.orderId,
            membershipYear: refund.settle?.year ?? app.membershipYear,
            recordedAt: refund.paidAt,
            recordedBy: manual ? refund.settle?.actor ?? null : null,
            certificationNote: manual ? refund.settle?.note ?? null : null,
            refund: { refundedAt: refund.at, refundedBy: refund.actor, refundSource: refund.source, refundReason: refund.reason },
        });
        writes.push({ step: "refunded-row", kind: refund.kind, order: manual ? null : refund.orderId, refundedAt: refund.at.toISOString() });
    }
    const slotPays = app.paidAt !== null && payingKind === "STORE_ORDER";
    const leftovers = [...(app.shopifyOrderId !== null && !slotPays ? [app.shopifyOrderId] : []), ...refunds.flatMap((r) => (r.orderId === null ? [] : [r.orderId]))];
    for (const order of new Set(leftovers)) {
        await lockOrderReversal(tx, order);
        if (await paymentRowForOrder(tx, order)) continue;
        await recordRefundedRow(tx, { processId: id, kind: "STORE_ORDER", shopifyOrderId: order, membershipYear: null, recordedAt: null, recordedBy: null, certificationNote: null, refund: null });
        writes.push({ step: "leftover-order", order });
    }

    // 4. The order old code made the payment, already held here as a non-paying row.
    if (app.paidAt !== null && slotPays && app.shopifyOrderId !== null && await promoteToPayingRow(tx, id, app.shopifyOrderId, app.paidAt, owedOpen)) {
        writes.push({ step: "promote-paying-row", order: app.shopifyOrderId, recordedAt: app.paidAt.toISOString() });
    }

    // 5. A payment or an open request old code recorded with no row. A payment no settle audit
    // row records, or one a refunded row already holds, is the Board's to settle.
    const year = lastSettle?.year ?? app.appliesToYear ?? app.membershipYear;
    const paidAt = app.paidAt;
    const recorded = (await rows()).some((p) => p.paying && (p.refundSource === null || sameTime(p.recordedAt, paidAt)));
    if (paidAt !== null && lastSettle && year !== null && !recorded) {
        const order = payingKind === "STORE_ORDER" ? app.shopifyOrderId : null;
        if (order !== null) await lockOrderReversal(tx, order);
        const taken = order !== null && (await paymentRowForOrder(tx, order)) !== null;
        if (!taken && (payingKind !== "STORE_ORDER" || order !== null)) {
            const planRequestId = lastSettle.approval ? await approvedRequest(tx, id, lastSettle) : null;
            const manual = payingKind !== "STORE_ORDER";
            await recordPayingRow(tx, {
                processId: id, kind: payingKind, shopifyOrderId: order, membershipYear: year, recordedAt: paidAt,
                recordedBy: manual ? lastSettle.actor : null, certificationNote: manual ? app.certificationNote : null, planRequestId,
            });
            if (owedOpen !== null) await markPayingRowRefundOwed(tx, id, owedOpen);
            writes.push({ step: "paying-row", kind: payingKind, order, recordedAt: paidAt.toISOString(), planRequestId });
        }
    }
    const openRequest = () => tx.paymentPlanRequest.findFirst({ where: { processId: id, outcome: null }, orderBy: { id: "desc" } });
    const requestYear = app.paymentPlanYear ?? app.membershipYear;
    if (app.isPaymentPlanRequested && requestYear !== null && !(await openRequest())) {
        const requestedAt = app.stageEnteredAt ?? app.createdAt;
        await openPlanRequest(tx, { processId: id, kind: app.scholarshipRequestKind, year: requestYear, requestedById: null, requestedAt });
        writes.push({ step: "open-plan-request", kind: app.scholarshipRequestKind, year: requestYear });
    }

    // 6. An open request old code ended, closed with the outcome its audit row records.
    const open = await openRequest();
    if (!app.isPaymentPlanRequested && open) {
        // A decision an earlier closed request already records is not this request's.
        const lastClosed = await tx.paymentPlanRequest.findFirst({ where: { processId: id, decidedAt: { not: null } }, orderBy: { decidedAt: "desc" }, select: { decidedAt: true } });
        const after = lastClosed?.decidedAt ?? null;
        const since = audits.filter((a) => a.timestamp >= open.requestedAt && (after === null || a.timestamp > after));
        const decision = since.filter((a) => outcomeOf(a) !== "WITHDRAWN").at(-1);
        const ended = decision ?? since.find(endsRequest);
        const outcome = decision ? outcomeOf(decision) : "WITHDRAWN";
        const decidedAt = ended?.timestamp ?? now;
        await closePlanRequest(tx, id, outcome, {
            decidedBy: ended ? actorOf(ended) : null,
            decidedAt,
            reason: outcome === "APPROVED" && decision ? text(decision.newData, "certificationNote") : null,
        });
        writes.push({ step: "close-plan-request", request: open.id, outcome, decidedAt: iso(decidedAt) });
    }

    // 7. The open request's kind follows the application's.
    if (app.isPaymentPlanRequested && app.scholarshipRequestKind !== null && open && open.kind !== app.scholarshipRequestKind) {
        await changePlanRequestKind(tx, id, app.scholarshipRequestKind);
        writes.push({ step: "plan-request-kind", request: open.id, kind: app.scholarshipRequestKind });
    }
    return writes;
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

/** Links the application's unlinked pair, if it has one, and returns what it wrote. */
async function linkUnlinkedPair(tx: TxClient, processId: number): Promise<Prisma.InputJsonObject | null> {
    const payments = await tx.membershipPayment.findMany({
        where: { processId },
        select: { id: true, kind: true, paying: true, planRequestId: true, refundSource: true, membershipYear: true },
    });
    const approved = await tx.paymentPlanRequest.findMany({ where: { processId, outcome: "APPROVED" }, select: { id: true, year: true } });
    const named = await tx.membershipPayment.findMany({ where: { planRequestId: { in: approved.map((r) => r.id) } }, select: { planRequestId: true } });
    const pair = unlinkedPair(payments, approved, new Set(named.flatMap((p) => (p.planRequestId === null ? [] : [p.planRequestId]))));
    if (pair === null) return null;
    await tx.membershipPayment.update({ where: { id: pair.paymentId }, data: { planRequestId: pair.requestId } });
    return { step: "link-plan-request", payment: pair.paymentId, request: pair.requestId };
}

/** The approved request an approval settle pays through: the open request it closes, or the one already closed at that time. */
async function approvedRequest(tx: TxClient, processId: number, settle: Settle): Promise<number | null> {
    const closed = await closePlanRequest(tx, processId, "APPROVED", { decidedBy: settle.actor, decidedAt: settle.at, reason: settle.note });
    if (closed !== null) return closed;
    const earlier = await tx.paymentPlanRequest.findFirst({ where: { processId, outcome: "APPROVED", decidedAt: settle.at }, orderBy: { id: "desc" }, select: { id: true } });
    return earlier?.id ?? null;
}
