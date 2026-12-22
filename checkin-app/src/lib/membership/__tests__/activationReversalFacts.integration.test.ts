/**
 * @jest-environment node
 */
/**
 * The two cached facts on a household application: `activatedAt`, written in the
 * transaction that activates it, and `paymentReversedAt`, written when the reversal
 * ledger records the order it is paid on. Each write runs through its own service
 * function, and the generated `derivedStatus` agrees with the stored `status` after it.
 */
import prisma from '@/lib/prisma';
import { config } from '@/lib/config';
import { systemActor } from '@/lib/auditActor';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { roleRows } from '@/lib/dev/fixtureRoles';
import { snapshotBoardSettings } from '@/test-helpers/boardSettings';
import { householdYear } from '@/lib/membership/lifecycle';
import { startIntake, submitIntake } from '@/lib/membership/intake';
import { markCheckStarted } from '@/lib/membership/checkStarted';
import { markContractSigned } from '@/lib/membership/external';
import { attest } from '@/lib/membership/review';
import { activate, certifyPaymentPlan } from '@/lib/membership/payment';
import { grantMembership } from '@/lib/membership/grant';
import { recordRefund } from '@/lib/membership/refund';
import { recordReversal } from '@/lib/finance/reconcile/exceptions';
import { DEV_SHOPIFY_REFUND_TABLE, recordUnreportedReversalOnProcess } from '@/lib/finance/reconcile/liveOrder';
import { deleteMembershipsWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';

jest.mock('@/lib/email', () => ({
    sendEmail: jest.fn().mockResolvedValue(true),
    runPaced: (tasks: Array<() => Promise<unknown>>) => Promise.all(tasks.map((t) => t())),
}));

const TAG = 'activation-reversal-facts-test';

let seq = 0;
let restoreBoardSettings: () => Promise<void> = async () => {};

/** A recheck window and a boundary a month out, so a check stamped today is current. */
async function setCheckPolicy() {
    const data = { bgRecheckMonths: 12, orgMembershipYearBoundary: new Date(Date.now() + 30 * 86400_000) };
    await prisma.boardSettings.upsert({ where: { id: 1 }, create: { id: 1, ...data }, update: data });
}

async function outsider(label: string, flags: { isBackgroundCheckReviewer?: boolean; isBoardMember?: boolean }) {
    const n = seq++;
    const p = await fixtureClient.person.create({
        data: { email: `${label}-${n}-${TAG}@example.com`, name: label, ...flags, roles: roleRows(flags), isHouseholdLead: true, household: { create: { name: `${label} ${n} ${TAG}` } } },
    });
    return p.id;
}

/** A household with a lead, an address, an emergency contact and a membership row. */
async function family() {
    const n = seq++;
    const household = await prisma.household.create({
        data: { name: `Family ${n} ${TAG}`, line1: '123 Test St', city: 'Austin', state: 'TX', postalCode: '78701' },
    });
    const lead = await fixtureClient.person.create({
        data: { email: `lead-${n}-${TAG}@example.com`, name: 'Lead Parent', isDeclaredAdult: true, householdId: household.id },
    });
    await prisma.person.update({ where: { id: lead.id }, data: { isHouseholdLead: true } });
    await prisma.emergencyContact.create({ data: { householdId: household.id, name: 'Out Of House', phone: '555-555-1212', phoneDigits: '5555551212', priority: 0 } });
    await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: household.id, status: 'NONE' } });
    return { householdId: household.id, leadId: lead.id };
}

/** A joining application submitted and signed, with the lead's check under way. */
async function signedWithCheckUnderway(leadId: number): Promise<{ app: number; review: number }> {
    const app = (await startIntake(leadId)).id;
    await submitIntake(leadId);
    await markCheckStarted(leadId, leadId);
    await markContractSigned(app);
    const review = await prisma.orgMembershipProcess.findFirstOrThrow({ where: { kind: 'PERSON_BG', subjectPersonId: leadId }, orderBy: { id: 'desc' } });
    return { app, review: review.id };
}

async function clearCheck(review: number) {
    await attest(await outsider('reviewer-a', { isBackgroundCheckReviewer: true }), review, { result: 'APPROVE' });
    await attest(await outsider('reviewer-b', { isBackgroundCheckReviewer: true }), review, { result: 'APPROVE' });
}

async function yearOf(processId: number): Promise<number> {
    return householdYear(await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: processId }, select: { id: true, kind: true, membershipYear: true } }));
}

const facts = (id: number) =>
    prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id }, select: { status: true, derivedStatus: true, activatedAt: true, paymentReversedAt: true, checkGate: true } });

async function wipe() {
    const households = await prisma.household.findMany({ where: { name: { contains: TAG } }, select: { id: true } });
    const ids = households.map((h) => h.id);
    const people = (await prisma.person.findMany({ where: { email: { contains: TAG } }, select: { id: true } })).map((p) => p.id);
    const processes = { OR: [{ orgMembership: { householdId: { in: ids } } }, { requestedForHouseholdId: { in: ids } }, { subjectPersonId: { in: people } }] };
    const processIds = (await prisma.orgMembershipProcess.findMany({ where: processes, select: { id: true } })).map((p) => p.id);
    await prisma.orderReversal.deleteMany({ where: { shopifyOrderId: { contains: TAG } } });
    await prisma.paymentException.deleteMany({ where: { shopifyOrderId: { contains: TAG } } });
    await prisma.auditLog.deleteMany({ where: { tableName: DEV_SHOPIFY_REFUND_TABLE, newData: { path: ['tag'], equals: TAG } } });
    await prisma.backgroundCheckAttestation.deleteMany({ where: { processId: { in: processIds } } });
    await prisma.auditLog.deleteMany({ where: { tableName: 'OrgMembershipProcess', affectedEntityId: { in: processIds } } });
    await deleteProcessesWithDependents(fixtureClient, { where: { id: { in: processIds } } });
    await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: ids } });
    await prisma.emergencyContact.deleteMany({ where: { householdId: { in: ids } } });
    await prisma.person.deleteMany({ where: { id: { in: people } } });
    await prisma.household.deleteMany({ where: { id: { in: ids } } });
}

beforeAll(async () => {
    restoreBoardSettings = await snapshotBoardSettings();
    // Shopify's order state is read from the dev refund table, never the network.
    jest.spyOn(config, 'shopifyMockActive').mockReturnValue(true);
});
beforeEach(async () => {
    await wipe();
    await setCheckPolicy();
});
afterAll(async () => {
    await wipe();
    await restoreBoardSettings();
    await prisma.$disconnect();
});

describe('activatedAt', () => {
    it('is written by a payment that activates a cleared application', async () => {
        const board = await outsider('board', { isBoardMember: true });
        const { leadId } = await family();
        const { app, review } = await signedWithCheckUnderway(leadId);
        await clearCheck(review);

        await certifyPaymentPlan(app, board, { year: await yearOf(app) });

        const after = await facts(app);
        expect(after).toMatchObject({ status: 'ACTIVE', derivedStatus: 'ACTIVE' });
        expect(after.activatedAt).not.toBeNull();
    });

    it('is written by a board grant', async () => {
        const board = await outsider('board', { isBoardMember: true });
        const { householdId, leadId } = await family();
        const { app, review } = await signedWithCheckUnderway(leadId);
        await clearCheck(review);

        await grantMembership(householdId, { actorId: board, reason: 'founding family' }, await yearOf(app), 'NONE');

        expect(await facts(app)).toMatchObject({ status: 'ACTIVE', derivedStatus: 'ACTIVE', activatedAt: expect.any(Date) });
    });

    it('is written by the settle that clears a paid application', async () => {
        const board = await outsider('board', { isBoardMember: true });
        const { leadId } = await family();
        const { app, review } = await signedWithCheckUnderway(leadId);
        await certifyPaymentPlan(app, board, { year: await yearOf(app) });
        expect(await facts(app)).toMatchObject({ status: 'PENDING_BG_CLEARANCE', derivedStatus: 'PENDING_BG_CLEARANCE', activatedAt: null });

        await clearCheck(review);

        expect(await facts(app)).toMatchObject({ status: 'ACTIVE', derivedStatus: 'ACTIVE', activatedAt: expect.any(Date) });
    });

    it('keeps an activated application ACTIVE when its gate drops', async () => {
        const board = await outsider('board', { isBoardMember: true });
        const { leadId } = await family();
        const { app, review } = await signedWithCheckUnderway(leadId);
        await clearCheck(review);
        await certifyPaymentPlan(app, board, { year: await yearOf(app) });

        // The gate's writer skips ACTIVE rows; this stands in for a gate that was left stale before activation.
        for (const checkGate of ['UNDERWAY', 'NOT_STARTED'] as const) {
            await prisma.orgMembershipProcess.update({ where: { id: app }, data: { checkGate } });
            expect(await facts(app)).toMatchObject({ status: 'ACTIVE', derivedStatus: 'ACTIVE', checkGate });
        }
    });
});

describe('paymentReversedAt', () => {
    async function paidOnOrder(order: string) {
        const { leadId } = await family();
        const { app, review } = await signedWithCheckUnderway(leadId);
        await activate(app, { via: 'payment', shopifyOrderId: order });
        expect(await facts(app)).toMatchObject({ status: 'PENDING_BG_CLEARANCE', paymentReversedAt: null });
        return { app, review };
    }

    it('is written when the ledger records a reversal of the paying order, and holds the application through clearance', async () => {
        const order = `${TAG}-chargeback-${seq++}`;
        const { app, review } = await paidOnOrder(order);

        await recordReversal(order, 'CHARGEBACK');

        const ledger = await prisma.orderReversal.findUniqueOrThrow({ where: { shopifyOrderId: order } });
        expect(await facts(app)).toMatchObject({ status: 'PENDING_BG_CLEARANCE', derivedStatus: 'PENDING_BG_CLEARANCE', paymentReversedAt: ledger.recordedAt });

        await clearCheck(review);
        expect(await facts(app)).toMatchObject({ status: 'PENDING_BG_CLEARANCE', derivedStatus: 'PENDING_BG_CLEARANCE', checkGate: 'CLEARED', activatedAt: null });
    });

    it('is written when a reversal Shopify reports is recorded on the application', async () => {
        const order = `${TAG}-refund-${seq++}`;
        const { app } = await paidOnOrder(order);
        await prisma.auditLog.create({
            data: { ...systemActor('webhook:shopify-refund'), action: 'CREATE', tableName: DEV_SHOPIFY_REFUND_TABLE, affectedEntityId: app, newData: { shopifyOrderId: order, tag: TAG } },
        });

        await recordUnreportedReversalOnProcess(app);

        expect(await facts(app)).toMatchObject({ derivedStatus: 'PENDING_BG_CLEARANCE', paymentReversedAt: expect.any(Date) });
    });

    it('is cleared with the payment when the refund is recorded', async () => {
        const board = await outsider('board', { isBoardMember: true });
        const order = `${TAG}-refunded-${seq++}`;
        const { app } = await paidOnOrder(order);
        await recordReversal(order, 'REFUND');

        await recordRefund(app, board, 'refunded in the store');

        expect(await facts(app)).toMatchObject({ status: 'PENDING_PAYMENT', derivedStatus: 'PENDING_PAYMENT', paymentReversedAt: null });
    });

    it('racing the settle that clears the application, leaves the derived step on the stored one either way', async () => {
        const order = `${TAG}-race-settle-${seq++}`;
        const { app, review } = await paidOnOrder(order);
        await attest(await outsider('reviewer-a', { isBackgroundCheckReviewer: true }), review, { result: 'APPROVE' });
        const second = await outsider('reviewer-b', { isBackgroundCheckReviewer: true });

        await Promise.all([recordReversal(order, 'CHARGEBACK'), attest(second, review, { result: 'APPROVE' })]);

        const after = await facts(app);
        expect(after.derivedStatus).toBe(after.status);
        expect(after.paymentReversedAt).not.toBeNull();
        // Activated before the reversal landed, or held by it.
        expect([['ACTIVE', true], ['PENDING_BG_CLEARANCE', false]]).toContainEqual([after.status, after.activatedAt !== null]);
    });

    it('racing a payment on the same order, marks the application whenever the payment is recorded', async () => {
        const { leadId } = await family();
        const { app } = await signedWithCheckUnderway(leadId);
        const order = `${TAG}-race-pay-${seq++}`;

        await Promise.all([recordReversal(order, 'REFUND'), activate(app, { via: 'payment', shopifyOrderId: order })]);

        const after = await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: app }, select: { paidAt: true, paymentReversedAt: true, status: true, derivedStatus: true } });
        expect(after.paymentReversedAt === null).toBe(after.paidAt === null);
        expect(after.derivedStatus).toBe(after.status);
    });

    it('leaves an application paid on another order alone', async () => {
        const order = `${TAG}-kept-${seq++}`;
        const { app } = await paidOnOrder(order);

        await recordReversal(`${TAG}-other-${seq++}`, 'REFUND');

        expect(await facts(app)).toMatchObject({ paymentReversedAt: null });
    });
});
