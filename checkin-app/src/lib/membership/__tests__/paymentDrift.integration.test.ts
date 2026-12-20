/**
 * @jest-environment node
 */
/**
 * The payment and plan-request drift report over a real database: each class seeded as
 * an application and its rows, the report run, and the class found once on its key.
 */
import type { Prisma } from '@/generated/prisma/client';
import prisma from '@/lib/prisma';
import { fixtureClient, type FixtureTx } from '@/lib/dev/fixtureClient';
import { deleteMembershipsWithDependents } from '@/test-helpers/membershipCleanup';
import { scanPaymentDrift } from '@/lib/membership/paymentDrift';
import { DRIFT_LIBRARY, driftProblemItems, runLifecycleReconcile } from '@/lib/lifecycleDrift';
import { TEST_MEMBERSHIP_YEAR } from '@/test-helpers/membershipYear';
import { withoutGuards } from '@/test-helpers/withoutGuards';

const TAG = 'payment-drift-test';
const T = new Date('2026-11-01T12:00:00Z');

let seq = 0;
const householdIds: number[] = [];
const orders: string[] = [];

/** The suite's own client, or a transaction that builds rows a database guard refuses. */
type Db = FixtureTx;

/** A household's membership row. */
async function membership(db: Db): Promise<number> {
    const household = await db.household.create({ data: { name: `Family ${seq++} ${TAG}` } });
    householdIds.push(household.id);
    return (await db.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: household.id, status: 'NONE' } })).id;
}

/** A joining application in a household of its own, waiting for payment, changed by the overrides. */
async function application(over: Partial<Prisma.OrgMembershipProcessUncheckedCreateInput> = {}, db: Db = fixtureClient): Promise<number> {
    const p = await db.orgMembershipProcess.create({
        data: {
            kind: 'INITIAL', status: 'PENDING_PAYMENT', orgMembershipId: await membership(db), membershipYear: TEST_MEMBERSHIP_YEAR,
            submittedAt: T, contractSignedAt: T, ...over,
        },
    });
    return p.id;
}

/** A signed, paid application held for its check. */
const paid = { status: 'PENDING_BG_CLEARANCE' as const, paidAt: T, appliesToYear: TEST_MEMBERSHIP_YEAR };

async function order(): Promise<string> {
    const id = `order-${seq++}-${TAG}`;
    orders.push(id);
    return id;
}

/** A store payment on `processId`, paying it at T, changed by the overrides. */
async function payment(processId: number, over: Partial<Prisma.MembershipPaymentUncheckedCreateInput> = {}, db: Db = fixtureClient): Promise<number> {
    const row = await db.membershipPayment.create({
        data: { processId, kind: 'STORE_ORDER', shopifyOrderId: await order(), membershipYear: TEST_MEMBERSHIP_YEAR, recordedAt: T, paying: true, ...over },
    });
    return row.id;
}

/** The classes the report finds under one key. */
async function classesOf(key: string, db: Db | typeof prisma = prisma): Promise<string[]> {
    return (await scanPaymentDrift(db)).filter((f) => f.key === key).map((f) => f.cls);
}

afterEach(async () => {
    await fixtureClient.paymentException.deleteMany({ where: { shopifyOrderId: { in: orders } } });
    await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: householdIds } });
    await prisma.lifecycleDriftReport.deleteMany({});
    await prisma.problemDismissal.deleteMany({ where: { library: DRIFT_LIBRARY } });
    await prisma.household.deleteMany({ where: { id: { in: householdIds } } });
    householdIds.length = 0;
    orders.length = 0;
});

describe('payment and plan-request drift report', () => {
    it('finds nothing on a paid application whose paying row agrees', async () => {
        const id = await application(paid);
        const row = await payment(id);
        expect(await classesOf(`process ${id}`)).toEqual([]);
        expect(await classesOf(`payment ${row}`)).toEqual([]);
    });

    it('payment-paid-at: a paid application whose paying row is refunded', async () => {
        const id = await application(paid);
        await payment(id, { refundSource: 'STORE', refundedAt: T });
        expect(await classesOf(`process ${id}`)).toEqual(['payment-paid-at']);
    });

    it('payment-refund-owed-at: owed back on the application, not on its paying row', async () => {
        const id = await application({ ...paid, refundOwedAt: T });
        await payment(id);
        expect(await classesOf(`process ${id}`)).toEqual(['payment-refund-owed-at']);
    });

    it('payment-plan-request: a plan asked for with no open request', async () => {
        const id = await application({ isPaymentPlanRequested: true, scholarshipRequestKind: 'SCHOLARSHIP', paymentPlanYear: TEST_MEMBERSHIP_YEAR });
        expect(await classesOf(`process ${id}`)).toEqual(['payment-plan-request']);
    });

    it('payment-order-on-two-rows: one store order on two applications\' rows', () => withoutGuards(fixtureClient, ['MembershipPayment_shopifyOrderId_key'], async (tx) => {
        const first = await application({}, tx);
        const second = await application({}, tx);
        const shared = await order();
        await payment(first, { shopifyOrderId: shared, refundSource: 'STORE', refundedAt: T }, tx);
        await payment(second, { shopifyOrderId: shared, refundSource: 'STORE', refundedAt: T }, tx);
        expect(await classesOf(`order ${shared}`, tx)).toEqual(['payment-order-on-two-rows']);
        expect(await classesOf(`process ${first}`, tx)).toEqual([]);
    }));

    it('payment-order-on-two-rows: one store order on two rows of the same application', () => withoutGuards(fixtureClient, ['MembershipPayment_shopifyOrderId_key'], async (tx) => {
        const id = await application({}, tx);
        const shared = await order();
        await payment(id, { shopifyOrderId: shared, refundSource: 'STORE', refundedAt: T }, tx);
        await payment(id, { shopifyOrderId: shared, refundSource: 'STORE', refundedAt: T }, tx);
        expect(await classesOf(`order ${shared}`, tx)).toEqual(['payment-order-on-two-rows']);
    }));

    it.each([
        ['an open', paid, ''],
        ['a closed', { ...paid, status: 'ARCHIVED' as const, archivedAt: T, archivedReason: 'BOARD' as const }, ' (closed)'],
    ])('payment-two-paying-rows: %s application with two unrefunded paying rows', (_, over, closed) => withoutGuards(fixtureClient, ['MembershipPayment_one_unrefunded_paying'], async (tx) => {
        const id = await application(over, tx);
        const first = await payment(id, {}, tx);
        const second = await payment(id, {}, tx);
        const findings = (await scanPaymentDrift(tx)).filter((f) => f.cls === 'payment-two-paying-rows' && f.processIds.includes(id));
        expect(findings.map((f) => f.key)).toEqual([`process ${id}${closed}, payments ${first}, ${second}`]);
    }));

    it('payment-two-paying-rows: an open application with two unrefunded paying rows has that one line alone', () => withoutGuards(fixtureClient, ['MembershipPayment_one_unrefunded_paying'], async (tx) => {
        const id = await application(paid, tx);
        const first = await payment(id, {}, tx);
        const second = await payment(id, {}, tx);
        const lines = (await scanPaymentDrift(tx)).filter((f) => f.processIds.includes(id));
        expect(lines.map((f) => `${f.key}: ${f.cls}`)).toEqual([`process ${id}, payments ${first}, ${second}: payment-two-paying-rows`]);
    }));

    it.each([
        ['one refunded and one unrefunded paying row', [{}, { refundSource: 'STORE' as const, refundedAt: T }]],
        ['a single paying row', [{}]],
    ])('payment-two-paying-rows: nothing with %s', async (_, rows) => {
        const id = await application(paid);
        for (const over of rows) await payment(id, over);
        expect((await scanPaymentDrift(prisma)).filter((f) => f.cls === 'payment-two-paying-rows' && f.processIds.includes(id))).toEqual([]);
    });

    it('payment-refund-unknown: a leftover order refunded at an unknown time', async () => {
        const id = await application();
        const row = await payment(id, { membershipYear: null, recordedAt: null, refundSource: 'UNKNOWN' });
        expect(await classesOf(`payment ${row}`)).toEqual(['payment-refund-unknown']);
    });

    it('payment-missing-year-or-time: a paying row with no year', async () => {
        const id = await application(paid);
        const row = await payment(id, { membershipYear: null });
        expect(await classesOf(`payment ${row}`)).toEqual(['payment-missing-year-or-time']);
    });

    it('payment-approval-unlinked: an approved plan no payment row names', async () => {
        const id = await application();
        const request = await fixtureClient.paymentPlanRequest.create({
            data: { processId: id, kind: 'PAYMENT_PLAN', year: TEST_MEMBERSHIP_YEAR, requestedAt: T, outcome: 'APPROVED', decidedAt: T },
        });
        expect(await classesOf(`plan request ${request.id}`)).toEqual(['payment-approval-unlinked']);
        expect(await classesOf(`process ${id}`)).toEqual([]);
    });

    it('payment-grant-as-certified: a certified payment its application never settled as one', async () => {
        const id = await application(paid);
        const row = await payment(id, { kind: 'PLAN_CERTIFIED', shopifyOrderId: null });
        expect(await classesOf(`payment ${row}`)).toEqual(['payment-grant-as-certified']);
    });

    it('info-duplicate-resolved-unrefunded: a duplicate kept after its problem was resolved', async () => {
        const id = await application(paid);
        await payment(id);
        const duplicateOrder = await order();
        const row = await payment(id, { shopifyOrderId: duplicateOrder, paying: false });
        await fixtureClient.paymentException.create({ data: { kind: 'DUPLICATE_MEMBERSHIP_PAYMENT', status: 'RESOLVED', shopifyOrderId: duplicateOrder, processId: id } });
        expect(await classesOf(`payment ${row}`)).toEqual(['info-duplicate-resolved-unrefunded']);
    });

    it('writes nothing to the rows it reads', async () => {
        const id = await application(paid);
        const row = await payment(id, { refundSource: 'STORE', refundedAt: T });
        const before = await prisma.membershipPayment.findUniqueOrThrow({ where: { id: row } });
        await scanPaymentDrift(prisma);
        expect(await prisma.membershipPayment.findUniqueOrThrow({ where: { id: row } })).toEqual(before);
    });
});

describe('the reconciler with payment findings', () => {
    it('records a gate finding on Problems with what to do, and leaves the information class off', async () => {
        const unpaid = await application(paid);
        await payment(unpaid, { refundSource: 'STORE', refundedAt: T });
        const kept = await application(paid);
        await payment(kept);
        const duplicateOrder = await order();
        const duplicate = await payment(kept, { shopifyOrderId: duplicateOrder, paying: false });
        await fixtureClient.paymentException.create({ data: { kind: 'DUPLICATE_MEMBERSHIP_PAYMENT', status: 'RESOLVED', shopifyOrderId: duplicateOrder, processId: kept } });

        await runLifecycleReconcile();

        const recorded = await prisma.lifecycleDriftReport.findMany({
            where: { key: { in: [`process ${unpaid}`, `payment ${duplicate}`] }, invariant: { in: ['payment-paid-at', 'info-duplicate-resolved-unrefunded'] } },
        });
        expect(recorded.map((r) => `${r.model} ${r.key}: ${r.invariant}`)).toEqual([`OrgMembershipProcess process ${unpaid}: payment-paid-at`]);
        const [item] = (await driftProblemItems()).filter((i) => i.id === `process ${unpaid}` && i.step === 'payment-paid-at');
        expect(item.detail).toContain('Paid time disagrees with the payment records');
    });
});
