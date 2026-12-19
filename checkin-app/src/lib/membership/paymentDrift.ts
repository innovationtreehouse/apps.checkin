import type {
    MembershipPaymentKind,
    OrgMembershipProcessStatus,
    PaymentPlanRequestOutcome,
    RefundSource,
    ScholarshipRequestKind,
} from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db-client";
import { jsonField } from "@/lib/membership/checkStanding";
import { writtenSince } from "@/lib/membership/signingDrift";
import { IN_FLIGHT_MS } from "@/lib/membership/trackDrift";
import type { PaymentDriftClass } from "@/lib/lifecycleDriftClasses";

/*
 * Compares each application's money columns and plan flags with its MembershipPayment
 * and PaymentPlanRequest rows, and lists rows the backfill could not fill in. Read-only.
 */

export type MoneyApplication = {
    id: number;
    status: OrgMembershipProcessStatus;
    paidAt: Date | null;
    refundOwedAt: Date | null;
    isPaymentPlanRequested: boolean;
    scholarshipRequestKind: ScholarshipRequestKind | null;
};

export type PaymentRow = {
    id: number;
    processId: number;
    kind: MembershipPaymentKind;
    shopifyOrderId: string | null;
    membershipYear: number | null;
    recordedAt: Date | null;
    planRequestId: number | null;
    paying: boolean;
    refundOwedAt: Date | null;
    refundSource: RefundSource | null;
};

export type PlanRequestRow = { id: number; processId: number; kind: ScholarshipRequestKind | null; outcome: PaymentPlanRequestOutcome | null };

/** What the audit rows and payment problems say about one payment row. */
export type PaymentFacts = {
    /** Its application has a settle audit row of a certified payment (manual, not a grant). */
    certifiedSettle: boolean;
    /** Its order's duplicate-payment problem is resolved, and none is open. */
    duplicateResolved: boolean;
};

const NO_PAYMENT_FACTS: PaymentFacts = { certifiedSettle: true, duplicateResolved: false };

/**
 * The application's caches against its rows: `paidAt` and `refundOwedAt` for an open one, the plan flag and kind for every one.
 * An application with more than one unrefunded paying row is `payment-two-paying-rows` alone, not also out of step on its paid time.
 */
export function classifyApplicationMoney(app: MoneyApplication, payments: readonly PaymentRow[], requests: readonly PlanRequestRow[]): PaymentDriftClass[] {
    const hits: PaymentDriftClass[] = [];
    const paying = payments.filter((p) => p.paying && p.refundSource === null);
    if (app.status !== "ARCHIVED" && paying.length <= 1) {
        const [row] = paying;
        const paidAgrees = app.paidAt === null
            ? paying.length === 0
            : paying.length === 1 && row.recordedAt?.getTime() === app.paidAt.getTime();
        if (!paidAgrees) hits.push("payment-paid-at");
        else if ((app.refundOwedAt !== null) !== (row !== undefined && row.refundOwedAt !== null)) hits.push("payment-refund-owed-at");
    }
    const open = requests.filter((r) => r.outcome === null);
    const planAgrees = app.isPaymentPlanRequested
        ? open.length === 1 && open[0].kind === app.scholarshipRequestKind
        : open.length === 0;
    if (!planAgrees) hits.push("payment-plan-request");
    return hits;
}

/** The classes one payment row falls in on its own. A refund with no time is one line, whatever else it lacks. */
export function classifyPaymentRow(row: PaymentRow, facts: PaymentFacts = NO_PAYMENT_FACTS): PaymentDriftClass[] {
    if (row.refundSource === "UNKNOWN") return ["payment-refund-unknown"];
    const hits: PaymentDriftClass[] = [];
    if (row.membershipYear === null || row.recordedAt === null) hits.push("payment-missing-year-or-time");
    if (row.kind === "PLAN_CERTIFIED" && row.planRequestId === null && !facts.certifiedSettle) hits.push("payment-grant-as-certified");
    if (!row.paying && row.refundSource === null && row.refundOwedAt === null && facts.duplicateResolved) hits.push("info-duplicate-resolved-unrefunded");
    return hits;
}

/** An approved request that no payment row of its own application names. */
export function approvalUnlinked(request: PlanRequestRow, payments: readonly PaymentRow[]): boolean {
    return request.outcome === "APPROVED" && !payments.some((p) => p.planRequestId === request.id && p.processId === request.processId);
}

/** Store orders held by more than one payment row, with their rows. */
export function sharedOrders<T extends PaymentRow>(payments: readonly T[]): Map<string, T[]> {
    const byOrder = new Map<string, T[]>();
    for (const p of payments) if (p.shopifyOrderId !== null) byOrder.set(p.shopifyOrderId, [...(byOrder.get(p.shopifyOrderId) ?? []), p]);
    return new Map([...byOrder].filter(([, rows]) => rows.length > 1));
}

/** Applications holding more than one unrefunded paying row, with those rows. */
export function payingRowsOverOne<T extends PaymentRow>(payments: readonly T[]): Map<number, T[]> {
    const byProcess = new Map<number, T[]>();
    for (const p of payments) if (p.paying && p.refundSource === null) byProcess.set(p.processId, [...(byProcess.get(p.processId) ?? []), p]);
    return new Map([...byProcess].filter(([, rows]) => rows.length > 1));
}

/** The key of a `payment-two-paying-rows` line: the application, whether it is closed, and its paying rows. */
export function payingRowsKey(processId: number, status: OrgMembershipProcessStatus | undefined, rows: readonly PaymentRow[]): string {
    return `process ${processId}${status === "ARCHIVED" ? " (closed)" : ""}, payments ${rows.map((p) => p.id).join(", ")}`;
}

/** Applications with a settle audit row of a certified payment: manual, not a grant, and not an order that settled nothing. */
async function certifiedSettles(db: DbClient, ids: number[]): Promise<Set<number>> {
    if (ids.length === 0) return new Set();
    const rows = await db.auditLog.findMany({
        where: { tableName: "OrgMembershipProcess", affectedEntityId: { in: ids }, newData: { path: ["via"], equals: "manual" } },
        select: { affectedEntityId: true, newData: true },
    });
    const certified = rows.filter((r) => jsonField(r.newData, "grantedYear") === undefined && jsonField(r.newData, "noMembershipItem") === undefined);
    return new Set(certified.map((r) => r.affectedEntityId));
}

/** Orders whose duplicate-payment problem is resolved, with none still open. */
async function resolvedDuplicates(db: DbClient, orders: string[]): Promise<Set<string>> {
    if (orders.length === 0) return new Set();
    const rows = await db.paymentException.findMany({
        where: { kind: "DUPLICATE_MEMBERSHIP_PAYMENT", shopifyOrderId: { in: orders } },
        select: { shopifyOrderId: true, status: true },
    });
    const open = new Set(rows.flatMap((r) => (r.status !== "RESOLVED" && r.shopifyOrderId !== null ? [r.shopifyOrderId] : [])));
    return new Set(rows.flatMap((r) => (r.status === "RESOLVED" && r.shopifyOrderId !== null && !open.has(r.shopifyOrderId) ? [r.shopifyOrderId] : [])));
}

export type PaymentFinding = {
    model: "OrgMembershipProcess" | "MembershipPayment" | "PaymentPlanRequest";
    key: string;
    /** The application's step, or the payment or request row's state. */
    status: string;
    cls: PaymentDriftClass | "info-settle-in-flight";
    /** The applications the finding is about. */
    processIds: number[];
};

/** Every money finding over the household applications in `processIds`, or over all of them, and their rows. */
async function findMoneyDrift(db: DbClient, processIds?: number[]): Promise<{ findings: PaymentFinding[]; statusOf: Map<number, OrgMembershipProcessStatus> }> {
    const scope = processIds === undefined ? {} : { id: { in: processIds } };
    const rowScope = processIds === undefined ? {} : { processId: { in: processIds } };
    const applications = await db.orgMembershipProcess.findMany({
        where: { kind: { in: ["INITIAL", "RENEWAL"] }, ...scope },
        select: { id: true, status: true, paidAt: true, refundOwedAt: true, isPaymentPlanRequested: true, scholarshipRequestKind: true },
        orderBy: { id: "asc" },
    });
    const payments = await db.membershipPayment.findMany({
        where: rowScope,
        select: {
            id: true, processId: true, kind: true, shopifyOrderId: true, membershipYear: true, recordedAt: true, planRequestId: true,
            paying: true, refundOwedAt: true, refundSource: true, state: true,
        },
        orderBy: { id: "asc" },
    });
    const requests = await db.paymentPlanRequest.findMany({
        where: rowScope,
        select: { id: true, processId: true, kind: true, outcome: true, state: true },
        orderBy: { id: "asc" },
    });

    const unproven = payments.filter((p) => p.kind === "PLAN_CERTIFIED" && p.planRequestId === null).map((p) => p.processId);
    const certified = await certifiedSettles(db, [...new Set(unproven)]);
    const duplicateOrders = payments.flatMap((p) => (!p.paying && p.refundSource === null && p.shopifyOrderId !== null ? [p.shopifyOrderId] : []));
    const resolved = await resolvedDuplicates(db, duplicateOrders);

    const findings: PaymentFinding[] = [];
    for (const app of applications) {
        const rows = payments.filter((p) => p.processId === app.id);
        const asked = requests.filter((r) => r.processId === app.id);
        for (const cls of classifyApplicationMoney(app, rows, asked)) findings.push({ model: "OrgMembershipProcess", key: `process ${app.id}`, status: app.status, cls, processIds: [app.id] });
    }
    for (const p of payments) {
        const facts = { certifiedSettle: certified.has(p.processId), duplicateResolved: p.shopifyOrderId !== null && resolved.has(p.shopifyOrderId) };
        for (const cls of classifyPaymentRow(p, facts)) findings.push({ model: "MembershipPayment", key: `payment ${p.id}`, status: p.state, cls, processIds: [p.processId] });
    }
    for (const r of requests) {
        if (approvalUnlinked(r, payments)) findings.push({ model: "PaymentPlanRequest", key: `plan request ${r.id}`, status: r.state, cls: "payment-approval-unlinked", processIds: [r.processId] });
    }
    for (const [order, rows] of sharedOrders(payments)) {
        findings.push({ model: "MembershipPayment", key: `order ${order}`, status: rows.map((p) => p.state).join(", "), cls: "payment-order-on-two-rows", processIds: rows.map((p) => p.processId) });
    }
    const statusOf = new Map(applications.map((a) => [a.id, a.status]));
    for (const [processId, rows] of payingRowsOverOne(payments)) {
        const status = statusOf.get(processId);
        findings.push({ model: "OrgMembershipProcess", key: payingRowsKey(processId, status, rows), status: status ?? "", cls: "payment-two-paying-rows", processIds: [processId] });
    }
    return { findings, statusOf };
}

const identity = (f: PaymentFinding) => `${f.key}|${f.cls}`;

/**
 * Every money finding over every household application and every payment and plan-request
 * row. The applications, payment rows and plan requests are read in separate queries, and
 * not every write to them leaves an audit row, so a finding is kept only if a second read
 * of its applications finds it again. An application an audit row touched in the last
 * `IN_FLIGHT_MS` is listed as in flight instead, with its rows; that audit read comes
 * last, so a write committed during the scan is caught by it. `processIds` limits the
 * scan to those applications and their rows.
 */
export async function scanPaymentDrift(db: DbClient, now: Date = new Date(), processIds?: number[]): Promise<PaymentFinding[]> {
    const first = await findMoneyDrift(db, processIds);
    const flagged = [...new Set(first.findings.flatMap((f) => f.processIds))];
    const again = flagged.length === 0 ? new Set<string>() : new Set((await findMoneyDrift(db, flagged)).findings.map(identity));
    const findings = first.findings.filter((f) => again.has(identity(f)));

    const recent = await writtenSince(db, new Date(now.getTime() - IN_FLIGHT_MS));
    const settled = findings.filter((f) => !f.processIds.some((id) => recent.processes.has(id)));
    const skipped = new Set(findings.flatMap((f) => f.processIds.filter((id) => recent.processes.has(id))));
    return [...settled, ...[...skipped].map((id): PaymentFinding => ({
        model: "OrgMembershipProcess", key: `process ${id}`, status: first.statusOf.get(id) ?? "", cls: "info-settle-in-flight", processIds: [id],
    }))];
}
