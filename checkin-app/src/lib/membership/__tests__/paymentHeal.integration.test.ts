/**
 * @jest-environment node
 */
/**
 * The payment heal over a real database: each application seeded with the rows and audit
 * rows old code leaves, the sweep run, and the rows found healed and audited. A second
 * sweep writes nothing.
 */
import type { Prisma } from '@/generated/prisma/client';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { logger } from '@/lib/logger';
import { deleteMembershipsWithDependents } from '@/test-helpers/membershipCleanup';
import { jsonField } from '@/lib/membership/checkStanding';
import { scanPaymentDrift } from '@/lib/membership/paymentDrift';
import { healPaymentDrift } from '@/lib/membership/paymentHeal';
import { IN_FLIGHT_MS } from '@/lib/membership/trackDrift';
import { DRIFT_LIBRARY, runLifecycleReconcile } from '@/lib/lifecycleDrift';
import type { PaymentDriftClass } from '@/lib/lifecycleDriftClasses';
import { TEST_MEMBERSHIP_YEAR } from '@/test-helpers/membershipYear';

/** An application whose paying-row or refunded-row write throws, set by the failed-heal tests. */
let mockFailingProcess: number | null = null;

jest.mock('@/lib/membership/paymentRows', () => {
    const actual = jest.requireActual<typeof import('@/lib/membership/paymentRows')>('@/lib/membership/paymentRows');
    return {
        ...actual,
        recordPayingRow: async (...args: Parameters<typeof actual.recordPayingRow>) => {
            if (args[1].processId === mockFailingProcess) throw new Error('payment row write failed');
            return actual.recordPayingRow(...args);
        },
        recordRefundedRow: async (...args: Parameters<typeof actual.recordRefundedRow>) => {
            if (args[1].processId === mockFailingProcess) throw new Error('refunded row write failed');
            return actual.recordRefundedRow(...args);
        },
    };
});

const TAG = 'payment-heal-test';
const HEAL_ACTOR = 'cron:lifecycle-reconcile';
const Y = TEST_MEMBERSHIP_YEAR;
const T0 = new Date('2026-10-20T12:00:00Z');
const T = new Date('2026-11-01T12:00:00Z');
const T2 = new Date('2026-11-05T12:00:00Z');

let seq = 0;
const householdIds: number[] = [];
const membershipIds: number[] = [];
const processIds: number[] = [];
const orders: string[] = [];

/** A household's membership row and a finance member who decides for it. */
async function household(status: 'NONE' | 'DENIED' = 'NONE'): Promise<{ orgMembershipId: number; deciderId: number }> {
    const n = seq++;
    const h = await prisma.household.create({ data: { name: `Family ${n} ${TAG}` } });
    householdIds.push(h.id);
    const decider = await fixtureClient.person.create({ data: { email: `finance-${n}-${TAG}@example.com`, name: 'Finance Member', isDeclaredAdult: true, isHouseholdLead: true, householdId: h.id } });
    const membership = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: h.id, status } });
    membershipIds.push(membership.id);
    return { orgMembershipId: membership.id, deciderId: decider.id };
}

/** A signed joining application waiting for payment in `orgMembershipId`, changed by the overrides. */
async function application(orgMembershipId: number, over: Partial<Prisma.OrgMembershipProcessUncheckedCreateInput> = {}): Promise<number> {
    const p = await fixtureClient.orgMembershipProcess.create({
        data: {
            kind: 'INITIAL', status: 'PENDING_PAYMENT', orgMembershipId, membershipYear: Y, submittedAt: T0, contractSignedAt: T0,
            checkGate: 'NOT_STARTED', stageEnteredAt: T0, ...over,
        },
    });
    processIds.push(p.id);
    return p.id;
}

/** Paid at T and held for its check. */
const paid = { status: 'PENDING_BG_CLEARANCE' as const, paidAt: T, appliesToYear: Y };

function order(): string {
    const id = `order-${seq++}-${TAG}`;
    orders.push(id);
    return id;
}

/** A store payment paying `processId` at T, changed by the overrides. */
async function payment(processId: number, over: Partial<Prisma.MembershipPaymentUncheckedCreateInput> = {}): Promise<number> {
    const row = await fixtureClient.membershipPayment.create({
        data: { processId, kind: 'STORE_ORDER', shopifyOrderId: order(), membershipYear: Y, recordedAt: T, paying: true, ...over },
    });
    return row.id;
}

/** A past audit row on an application, as old code wrote it. */
const audit = (processId: number, oldData: Prisma.InputJsonValue, newData: Prisma.InputJsonValue, timestamp: Date, actor: { actorId?: number; actorSystem?: string | null } = {}) =>
    prisma.auditLog.create({
        data: { actorId: actor.actorId ?? 0, actorSystem: actor.actorSystem === undefined ? `system:${TAG}` : actor.actorSystem, action: 'EDIT', tableName: 'OrgMembershipProcess', affectedEntityId: processId, oldData, newData, timestamp },
    });

/** Old code's settle of a store order at `at`. */
const storeSettle = (processId: number, at: Date) => audit(processId, { status: 'PENDING_PAYMENT' }, { status: 'PENDING_BG_CLEARANCE', via: 'payment', paid: true }, at);

const rowsOf = (processId: number) => prisma.membershipPayment.findMany({ where: { processId }, orderBy: { id: 'asc' } });
const requestsOf = (processId: number) => prisma.paymentPlanRequest.findMany({ where: { processId }, orderBy: { id: 'asc' } });

/** The payment heal's audit rows on an application. */
async function healAudits(processId: number) {
    const rows = await prisma.auditLog.findMany({ where: { tableName: 'OrgMembershipProcess', affectedEntityId: processId, actorSystem: HEAL_ACTOR }, orderBy: { id: 'asc' } });
    return rows.filter((r) => jsonField(r.newData, 'writes') !== undefined);
}

async function classesOf(processId: number): Promise<string[]> {
    return (await scanPaymentDrift(prisma)).filter((f) => f.key === `process ${processId}`).map((f) => f.cls);
}

const stepOf = async (processId: number) => (await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: processId } })).status;

/**
 * Runs the sweep and checks the application's heal was audited once, fixing `classes`, and
 * left its step alone; runs it again and checks nothing more was written to its rows.
 */
async function healOnce(processId: number, classes: PaymentDriftClass[]) {
    const step = await stepOf(processId);
    const summary = await runLifecycleReconcile();
    for (const cls of classes) expect(summary.paymentHealed[cls]).toBeGreaterThanOrEqual(1);
    const audits = await healAudits(processId);
    expect(audits).toHaveLength(1);
    expect(jsonField(audits[0].newData, 'healed')).toEqual(classes);
    expect(await classesOf(processId)).toEqual([]);

    const healed = { rows: await rowsOf(processId), requests: await requestsOf(processId) };
    await runLifecycleReconcile();
    expect(await healAudits(processId)).toHaveLength(1);
    expect({ rows: await rowsOf(processId), requests: await requestsOf(processId) }).toEqual(healed);
    expect(await stepOf(processId)).toBe(step);
    return healed;
}

afterEach(async () => {
    jest.restoreAllMocks();
    mockFailingProcess = null;
    // The sweep's signing heal opens a request for each open application here.
    const linked = await prisma.orgMembershipProcess.findMany({ where: { id: { in: processIds } }, select: { signingRequestId: true } });
    const requestIds = linked.flatMap((p) => (p.signingRequestId === null ? [] : [p.signingRequestId]));
    await prisma.auditLog.deleteMany({
        where: {
            OR: [
                { actorSystem: `system:${TAG}` },
                { tableName: 'SigningRequest', affectedEntityId: { in: requestIds } },
                { tableName: 'OrgMembershipProcess', affectedEntityId: { in: processIds } },
                { tableName: 'OrgMembership', affectedEntityId: { in: membershipIds } },
            ],
        },
    });
    await fixtureClient.paymentException.deleteMany({ where: { shopifyOrderId: { in: orders } } });
    await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: householdIds } });
    await prisma.lifecycleDriftReport.deleteMany({});
    await prisma.problemDismissal.deleteMany({ where: { library: DRIFT_LIBRARY } });
    await fixtureClient.person.deleteMany({ where: { householdId: { in: householdIds } } });
    await prisma.household.deleteMany({ where: { id: { in: householdIds } } });
    householdIds.length = 0;
    membershipIds.length = 0;
    processIds.length = 0;
    orders.length = 0;
});

describe('the payment heal', () => {
    it('payment-paid-at: records on the paying row a refund old code recorded on the application alone', async () => {
        const shopifyOrderId = order();
        const id = await application((await household()).orgMembershipId, { shopifyOrderId, appliesToYear: Y });
        await payment(id, { shopifyOrderId });
        await audit(id, { status: 'PENDING_BG_CLEARANCE', paidAt: T.toISOString(), shopifyOrderId }, { status: 'PENDING_PAYMENT', paidAt: null, refundRecorded: true, reason: 'Store refund' }, T2, { actorSystem: 'webhook:shopify-refund' });

        const { rows } = await healOnce(id, ['payment-paid-at']);

        expect(rows).toEqual([expect.objectContaining({ shopifyOrderId, paying: true, refundSource: 'STORE', refundedAt: T2, refundReason: 'Store refund', refundedById: null })]);
    });

    it('payment-paid-at: records the store payment old code made', async () => {
        const shopifyOrderId = order();
        const id = await application((await household()).orgMembershipId, { ...paid, shopifyOrderId });
        await storeSettle(id, T);

        const { rows } = await healOnce(id, ['payment-paid-at']);

        expect(rows).toEqual([expect.objectContaining({ kind: 'STORE_ORDER', shopifyOrderId, membershipYear: Y, recordedAt: T, paying: true, refundSource: null })]);
    });

    it('payment-paid-at and payment-plan-request: records old code\'s approval, closing its request and linking the paying row', async () => {
        const h = await household();
        const id = await application(h.orgMembershipId, { ...paid, certificationNote: 'Approved plan' });
        const request = await fixtureClient.paymentPlanRequest.create({ data: { processId: id, kind: 'PAYMENT_PLAN', year: Y, requestedAt: T0 } });
        await audit(
            id,
            { status: 'PENDING_PAYMENT' },
            { status: 'PENDING_BG_CLEARANCE', via: 'manual', paid: true, certificationNote: 'Approved plan', paymentPlanApproved: true, isPaymentPlanRequested: false, appliesToYear: Y },
            T,
            { actorId: h.deciderId, actorSystem: null },
        );

        const { rows, requests } = await healOnce(id, ['payment-paid-at', 'payment-plan-request']);

        expect(requests).toEqual([expect.objectContaining({ id: request.id, outcome: 'APPROVED', decidedById: h.deciderId, decidedAt: T, reason: 'Approved plan' })]);
        expect(rows).toEqual([expect.objectContaining({
            kind: 'PLAN_CERTIFIED', shopifyOrderId: null, recordedAt: T, recordedById: h.deciderId, certificationNote: 'Approved plan', planRequestId: request.id, paying: true,
        })]);
    });

    it('payment-paid-at: promotes the order old code made the payment after a refund', async () => {
        const later = order();
        const id = await application((await household()).orgMembershipId, { ...paid, paidAt: T2, shopifyOrderId: later });
        await payment(id, { refundSource: 'BOARD', refundedAt: T });
        const duplicate = await payment(id, { shopifyOrderId: later, paying: false });
        await storeSettle(id, T2);

        const { rows } = await healOnce(id, ['payment-paid-at']);

        expect(rows.find((r) => r.id === duplicate)).toEqual(expect.objectContaining({ paying: true, recordedAt: T2, refundSource: null }));
    });

    it('payment-refund-owed-at: marks the paying row owed back as its denied application is', async () => {
        const h = await household('DENIED');
        await prisma.auditLog.create({
            data: { actorId: 0, actorSystem: `system:${TAG}`, action: 'EDIT', tableName: 'OrgMembership', affectedEntityId: h.orgMembershipId, oldData: { status: 'NONE' }, newData: { status: 'DENIED' }, timestamp: T2 },
        });
        const id = await application(h.orgMembershipId, { ...paid, refundOwedAt: T2 });
        await payment(id);

        const { rows } = await healOnce(id, ['payment-refund-owed-at']);

        expect(rows).toEqual([expect.objectContaining({ paying: true, refundOwedAt: T2 })]);
    });

    it('payment-plan-request: opens the request old code recorded only as a flag', async () => {
        const id = await application((await household()).orgMembershipId, { isPaymentPlanRequested: true, scholarshipRequestKind: 'SCHOLARSHIP', paymentPlanYear: Y, stageEnteredAt: T });

        const { requests } = await healOnce(id, ['payment-plan-request']);

        expect(requests).toEqual([expect.objectContaining({ kind: 'SCHOLARSHIP', year: Y, requestedAt: T, requestedById: null, outcome: null })]);
    });

    it('payment-plan-request: closes a request old code refused, with the refusal its audit row records', async () => {
        const h = await household();
        const id = await application(h.orgMembershipId);
        await fixtureClient.paymentPlanRequest.create({ data: { processId: id, kind: 'PAYMENT_PLAN', year: Y, requestedAt: T } });
        await audit(id, { isPaymentPlanRequested: true }, { paymentPlanDenied: true, isPaymentPlanRequested: false }, T2, { actorId: h.deciderId, actorSystem: null });

        const { requests } = await healOnce(id, ['payment-plan-request']);

        expect(requests).toEqual([expect.objectContaining({ outcome: 'REFUSED', decidedById: h.deciderId, decidedAt: T2, reason: null })]);
    });

    it('payment-plan-request: closes a request asked again after a refusal as withdrawn by the later payment', async () => {
        const h = await household();
        const shopifyOrderId = order();
        const id = await application(h.orgMembershipId, { ...paid, paidAt: T2, shopifyOrderId });
        await fixtureClient.paymentPlanRequest.create({ data: { processId: id, kind: 'PAYMENT_PLAN', year: Y, requestedAt: T0, outcome: 'REFUSED', decidedById: h.deciderId, decidedAt: T } });
        const asked = await fixtureClient.paymentPlanRequest.create({ data: { processId: id, kind: 'PAYMENT_PLAN', year: Y, requestedAt: T0 } });
        await audit(id, { isPaymentPlanRequested: true }, { paymentPlanDenied: true, isPaymentPlanRequested: false }, T, { actorId: h.deciderId, actorSystem: null });
        await storeSettle(id, T2);

        const { requests } = await healOnce(id, ['payment-paid-at', 'payment-plan-request']);

        expect(requests.find((r) => r.id === asked.id)).toEqual(expect.objectContaining({ outcome: 'WITHDRAWN', decidedAt: T2, decidedById: null }));
    });

    it('payment-plan-request: copies the kind the family asked again with', async () => {
        const id = await application((await household()).orgMembershipId, { isPaymentPlanRequested: true, scholarshipRequestKind: 'PAYMENT_PLAN', paymentPlanYear: Y });
        await fixtureClient.paymentPlanRequest.create({ data: { processId: id, kind: 'SCHOLARSHIP', year: Y, requestedAt: T } });

        const { requests } = await healOnce(id, ['payment-plan-request']);

        expect(requests).toEqual([expect.objectContaining({ kind: 'PAYMENT_PLAN', outcome: null })]);
    });

    it('records a refunded row for a refund old code recorded on a payment no row holds', async () => {
        const h = await household();
        const shopifyOrderId = order();
        const id = await application(h.orgMembershipId, { shopifyOrderId });
        await audit(id, { status: 'PENDING_BG_CLEARANCE', paidAt: T.toISOString(), shopifyOrderId }, { status: 'PENDING_PAYMENT', paidAt: null, refundRecorded: true, reason: 'Refunded by the Board' }, T2, { actorId: h.deciderId, actorSystem: null });

        const summary = await runLifecycleReconcile();

        expect(summary.refundRowsRecorded).toBeGreaterThanOrEqual(1);
        const rows = await rowsOf(id);
        expect(rows).toEqual([expect.objectContaining({
            kind: 'STORE_ORDER', shopifyOrderId, membershipYear: Y, recordedAt: T, paying: true,
            refundSource: 'BOARD', refundedAt: T2, refundedById: h.deciderId, refundReason: 'Refunded by the Board',
        })]);
        expect(await healAudits(id)).toHaveLength(1);
        await runLifecycleReconcile();
        expect(await rowsOf(id)).toEqual(rows);
        expect(await healAudits(id)).toHaveLength(1);
    });

    it('records an order left on an unpaid application as refunded at an unknown time', async () => {
        const shopifyOrderId = order();
        const id = await application((await household()).orgMembershipId, { shopifyOrderId });

        await runLifecycleReconcile();

        const rows = await rowsOf(id);
        expect(rows).toEqual([expect.objectContaining({ shopifyOrderId, paying: true, refundSource: 'UNKNOWN', recordedAt: null, refundedAt: null })]);
        await runLifecycleReconcile();
        expect(await rowsOf(id)).toEqual(rows);
        expect(await healAudits(id)).toHaveLength(1);
    });
});

describe('what the payment heal leaves alone', () => {
    /** An application whose paying row old code refunded on the application alone, which the heal would otherwise record. */
    async function refundedByOldCode(over: Partial<Prisma.MembershipPaymentUncheckedCreateInput> = {}) {
        const shopifyOrderId = order();
        const id = await application((await household()).orgMembershipId, { shopifyOrderId });
        await payment(id, { shopifyOrderId, ...over });
        await audit(id, { paidAt: T.toISOString(), shopifyOrderId }, { paidAt: null, refundRecorded: true }, T2, { actorSystem: 'webhook:shopify-refund' });
        return { id, shopifyOrderId };
    }

    it('leaves an application whose paying row has no membership year', async () => {
        const { id } = await refundedByOldCode({ membershipYear: null });
        const before = await rowsOf(id);

        await runLifecycleReconcile();

        expect(await rowsOf(id)).toEqual(before);
        expect(await healAudits(id)).toEqual([]);
        const listed = await prisma.lifecycleDriftReport.findMany({ where: { key: `payment ${before[0].id}` } });
        expect(listed.map((r) => r.invariant)).toEqual(['payment-missing-year-or-time']);
    });

    it('leaves a paid application no settle audit row explains', async () => {
        const id = await application((await household()).orgMembershipId, paid);
        await payment(id, { refundSource: 'STORE', refundedAt: T });
        const before = await rowsOf(id);

        await runLifecycleReconcile();

        expect(await rowsOf(id)).toEqual(before);
        expect(await classesOf(id)).toEqual(['payment-paid-at']);
    });

    it('skips an application in flight', async () => {
        const { id } = await refundedByOldCode();
        await audit(id, {}, { note: 'just written' }, new Date());
        const before = await rowsOf(id);

        await runLifecycleReconcile();

        expect(await rowsOf(id)).toEqual(before);
        expect(await healAudits(id)).toEqual([]);
    });

    it('heals an application written moments ago on a later run', async () => {
        const { id } = await refundedByOldCode();
        await audit(id, {}, { note: 'just written' }, new Date());
        await runLifecycleReconcile();
        expect(await healAudits(id)).toEqual([]);

        await healPaymentDrift(new Date(Date.now() + IN_FLIGHT_MS + 60_000));

        expect(await rowsOf(id)).toEqual([expect.objectContaining({ refundSource: 'STORE', refundedAt: T2 })]);
        expect(await healAudits(id)).toHaveLength(1);
    });

    it('a heal that throws is logged and listed as a failed heal, and the other households are still healed', async () => {
        const failing = await application((await household()).orgMembershipId, { ...paid, shopifyOrderId: order() });
        await storeSettle(failing, T);
        const healing = await application((await household()).orgMembershipId, { ...paid, shopifyOrderId: order() });
        await storeSettle(healing, T);
        mockFailingProcess = failing;
        const logged = jest.spyOn(logger, 'error').mockImplementation(() => {});

        const summary = await runLifecycleReconcile();

        expect(summary.failed).toBeGreaterThanOrEqual(1);
        expect(logged).toHaveBeenCalledWith(expect.stringContaining(`${failing}`), expect.any(Error));
        expect(await rowsOf(failing)).toEqual([]);
        expect(await healAudits(failing)).toEqual([]);
        expect(await rowsOf(healing)).toHaveLength(1);
        const recorded = await prisma.lifecycleDriftReport.findMany({ where: { key: `process ${failing}` } });
        expect(recorded.map((r) => r.invariant).filter((i) => i.startsWith('payment')).sort()).toEqual(['payment-heal-failed', 'payment-paid-at']);
    });

    it('lists a failed heal of an application only the refund rules found', async () => {
        const shopifyOrderId = order();
        const failing = await application((await household()).orgMembershipId, { shopifyOrderId });
        await audit(failing, { paidAt: T.toISOString(), shopifyOrderId }, { paidAt: null, refundRecorded: true }, T2);
        mockFailingProcess = failing;
        jest.spyOn(logger, 'error').mockImplementation(() => {});

        const summary = await runLifecycleReconcile();

        expect(summary.failed).toBeGreaterThanOrEqual(1);
        expect(await rowsOf(failing)).toEqual([]);
        const recorded = await prisma.lifecycleDriftReport.findMany({ where: { key: `process ${failing}` } });
        expect(recorded.map((r) => r.invariant)).toContain('payment-heal-failed');
    });
});

describe('the link of an unlinked certified payment to its approved plan', () => {
    /** An application paid at T by a certified payment, with no request linked, and an approved plan request. */
    async function unlinkedPairOn(over: Partial<Prisma.MembershipPaymentUncheckedCreateInput> = {}) {
        const h = await household();
        const id = await application(h.orgMembershipId, paid);
        const payment = await fixtureClient.membershipPayment.create({
            data: { processId: id, kind: 'PLAN_CERTIFIED', membershipYear: Y, recordedAt: T, recordedById: h.deciderId, paying: true, ...over },
        });
        const request = await approvedPlan(id, h.deciderId);
        return { id, deciderId: h.deciderId, paymentId: payment.id, requestId: request };
    }

    async function approvedPlan(processId: number, deciderId: number): Promise<number> {
        const r = await fixtureClient.paymentPlanRequest.create({
            data: { processId, kind: 'PAYMENT_PLAN', year: Y, requestedAt: T0, outcome: 'APPROVED', decidedById: deciderId, decidedAt: T },
        });
        return r.id;
    }

    /** Every finding the report lists on the application, its rows' included. */
    async function findingsOn(processId: number): Promise<string[]> {
        return (await scanPaymentDrift(prisma)).filter((f) => f.processIds.includes(processId)).map((f) => f.cls);
    }

    it('links the pair, clearing both findings, once', async () => {
        const { id, paymentId, requestId } = await unlinkedPairOn();
        expect(await findingsOn(id)).toEqual(['payment-grant-as-certified', 'payment-approval-unlinked']);

        const summary = await runLifecycleReconcile();

        expect(summary.paymentHealed['payment-grant-as-certified']).toBeGreaterThanOrEqual(1);
        expect(summary.paymentHealed['payment-approval-unlinked']).toBeGreaterThanOrEqual(1);
        const rows = await rowsOf(id);
        expect(rows).toEqual([expect.objectContaining({ id: paymentId, planRequestId: requestId, paying: true, recordedAt: T, refundSource: null })]);
        expect(await findingsOn(id)).toEqual([]);
        const audits = await healAudits(id);
        expect(audits).toHaveLength(1);
        expect(jsonField(audits[0].newData, 'healed')).toEqual(['payment-grant-as-certified', 'payment-approval-unlinked']);
        expect(jsonField(audits[0].newData, 'writes')).toEqual([{ step: 'link-plan-request', payment: paymentId, request: requestId }]);

        await runLifecycleReconcile();
        expect(await rowsOf(id)).toEqual(rows);
        expect(await healAudits(id)).toHaveLength(1);
    });

    it('links a pair whose certified settle is audited, clearing the unlinked approval', async () => {
        const { id, deciderId, paymentId, requestId } = await unlinkedPairOn();
        await audit(id, { status: 'PENDING_PAYMENT' }, { status: 'PENDING_BG_CLEARANCE', via: 'manual', paid: true, appliesToYear: Y }, T, { actorId: deciderId, actorSystem: null });
        expect(await findingsOn(id)).toEqual(['payment-approval-unlinked']);

        await runLifecycleReconcile();

        expect(await rowsOf(id)).toEqual([expect.objectContaining({ id: paymentId, planRequestId: requestId })]);
        expect(await findingsOn(id)).toEqual([]);
        expect(jsonField((await healAudits(id))[0].newData, 'healed')).toEqual(['payment-approval-unlinked']);
    });

    it('leaves an application with two approved plans no payment names', async () => {
        const { id, deciderId } = await unlinkedPairOn();
        await approvedPlan(id, deciderId);
        const before = await rowsOf(id);

        await runLifecycleReconcile();

        expect(await rowsOf(id)).toEqual(before);
        expect(await healAudits(id)).toEqual([]);
        expect(await findingsOn(id)).toEqual(['payment-grant-as-certified', 'payment-approval-unlinked', 'payment-approval-unlinked']);
    });

    it('leaves a refunded certified payment', async () => {
        const { id } = await unlinkedPairOn({ refundSource: 'BOARD', refundedAt: T2 });
        const before = await rowsOf(id);

        await runLifecycleReconcile();

        expect(await rowsOf(id)).toEqual(before);
        expect(await healAudits(id)).toEqual([]);
    });

    it('leaves a certified payment for a year its approved plan is not for', async () => {
        const { id } = await unlinkedPairOn({ membershipYear: Y - 1 });
        const before = await rowsOf(id);

        await runLifecycleReconcile();

        expect(await rowsOf(id)).toEqual(before);
        expect(await healAudits(id)).toEqual([]);
        expect(await findingsOn(id)).toEqual(['payment-grant-as-certified', 'payment-approval-unlinked']);
    });

    it('leaves a certified payment with no year recorded', async () => {
        const { id } = await unlinkedPairOn({ membershipYear: null });

        await runLifecycleReconcile();

        expect(await rowsOf(id)).toEqual([expect.objectContaining({ planRequestId: null })]);
        expect(await findingsOn(id)).toEqual(expect.arrayContaining(['payment-grant-as-certified', 'payment-approval-unlinked']));
    });

    it('leaves a certified payment whose approved plan is on another application', async () => {
        const h = await household();
        const paidHere = await application(h.orgMembershipId, paid);
        await fixtureClient.membershipPayment.create({ data: { processId: paidHere, kind: 'PLAN_CERTIFIED', membershipYear: Y, recordedAt: T, paying: true } });
        const approvedThere = await application(h.orgMembershipId, { kind: 'RENEWAL' });
        await approvedPlan(approvedThere, h.deciderId);

        await runLifecycleReconcile();

        expect(await rowsOf(paidHere)).toEqual([expect.objectContaining({ planRequestId: null })]);
        expect(await findingsOn(paidHere)).toEqual(['payment-grant-as-certified']);
        expect(await findingsOn(approvedThere)).toEqual(['payment-approval-unlinked']);
    });
});
