/**
 * @jest-environment node
 */
/**
 * Every membership payment, refund and plan-request event writes the application's
 * money columns and plan flags, and the MembershipPayment and PaymentPlanRequest rows,
 * and the two copies agree after each one.
 */
import { POST as ApprovePost } from '@/app/api/finance-ops/membership-payment-plans/route';
import { POST as RefusePost } from '@/app/api/finance-ops/membership-payment-plans/refuse/route';
import { POST as RequestPost } from '@/app/api/membership/request-payment-plan/route';
import { POST as HouseholdPost } from '@/app/api/membership-ops/households/route';
import type { NextRequest as NextRequestType } from 'next/server';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { activateByProcessId, certifyPaymentPlan, recordDeniedHouseholdOrder } from '@/lib/membership/payment';
import { recordRefund } from '@/lib/membership/refund';
import { archiveApplication, closeHouseholdApplications, lockOpenApplications } from '@/lib/membership/archive';
import { personActor } from '@/lib/auditActor';
import { raiseMembershipPaymentOutcome } from '@/lib/finance/reconcile/membership';
import type { OrgMembershipProcessStatus, OrgMembershipStatus } from '@/generated/prisma/client';
import { setMembershipYearBoundary } from '@/test-helpers/boardSettings';
import { TEST_MEMBERSHIP_YEAR } from '@/test-helpers/membershipYear';
import { deleteMembershipsWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';
import { applicationTracks } from '@/test-helpers/applicationTracks';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/email');
jest.mock('@/lib/finance/reconcile/liveOrder', () => ({
    recordUnreportedReversal: jest.fn().mockResolvedValue(undefined),
    recordUnreportedReversalOnProcess: jest.fn().mockResolvedValue(undefined),
}));

const mockSession = jest.requireMock<{ getServerSession: jest.Mock }>('next-auth/next').getServerSession;

const TAG = 'money-plan-dual-writes-test';
const YEAR = TEST_MEMBERSHIP_YEAR;

// jest.setup.js mocks next/server down to NextResponse; the routes need a real request.
const { NextRequest } = jest.requireActual<{ NextRequest: typeof NextRequestType }>('next/server');
const post = (url: string, body: unknown) => new NextRequest(url, { method: 'POST', body: JSON.stringify(body) });

describe('money and plan dual writes', () => {
    let boardId: number;
    let seq = 0;
    let restoreBoundary: () => Promise<void> = async () => {};
    const order = () => `${TAG}-${seq++}`;

    async function application(opts: { status?: OrgMembershipProcessStatus; household?: OrgMembershipStatus; paidAt?: Date; shopifyOrderId?: string } = {}) {
        const n = seq++;
        const home = await prisma.household.create({ data: { name: `Family ${n} ${TAG}` } });
        const lead = await fixtureClient.person.create({ data: { name: 'Lead', email: `lead-${n}-${TAG}@example.com`, householdId: home.id, isHouseholdLead: true } });
        const membership = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: home.id, status: opts.household ?? 'NONE' } });
        const process = await fixtureClient.orgMembershipProcess.create({
            data: {
                orgMembershipId: membership.id,
                kind: 'INITIAL',
                membershipYear: YEAR,
                ...applicationTracks('INITIAL', opts.status ?? 'PENDING_PAYMENT'),
                contractSignedAt: new Date(),
                paidAt: opts.paidAt ?? null,
                shopifyOrderId: opts.shopifyOrderId ?? null,
            },
        });
        return { processId: process.id, leadId: lead.id, membershipId: membership.id, householdId: home.id };
    }

    /** The application's money columns and plan flags agree with its rows. */
    async function expectCopiesAgree(processId: number) {
        const app = await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: processId } });
        const paying = await prisma.membershipPayment.findMany({ where: { processId, paying: true, refundSource: null } });
        if (app.paidAt) {
            expect(paying).toHaveLength(1);
            expect(paying[0].recordedAt).toEqual(app.paidAt);
            expect(paying[0].membershipYear).toBe(app.appliesToYear ?? YEAR);
            if (paying[0].kind === 'STORE_ORDER') expect(paying[0].shopifyOrderId).toBe(app.shopifyOrderId);
            expect(paying[0].refundOwedAt).toEqual(app.refundOwedAt);
        } else {
            expect(paying).toHaveLength(0);
            expect(app.refundOwedAt).toBeNull();
        }
        const open = await prisma.paymentPlanRequest.findMany({ where: { processId, outcome: null } });
        expect(open).toHaveLength(app.isPaymentPlanRequested ? 1 : 0);
        if (app.isPaymentPlanRequested) {
            expect(open[0].kind).toBe(app.scholarshipRequestKind);
            expect(open[0].year).toBe(app.paymentPlanYear);
        }
    }

    const requestsOf = (processId: number) => prisma.paymentPlanRequest.findMany({ where: { processId }, orderBy: { id: 'asc' } });
    const paymentsOf = (processId: number) => prisma.membershipPayment.findMany({ where: { processId }, orderBy: { id: 'asc' } });

    async function request(processId: number, leadId: number, kind: string) {
        mockSession.mockResolvedValue({ user: { id: leadId } });
        expect((await RequestPost(post('http://localhost/api/membership/request-payment-plan', { processId, kind }))).status).toBe(200);
    }

    async function wipe() {
        const homes = (await prisma.household.findMany({ where: { name: { contains: TAG } }, select: { id: true } })).map((h) => h.id);
        const processIds = (await prisma.orgMembershipProcess.findMany({ where: { orgMembership: { householdId: { in: homes } } }, select: { id: true } })).map((p) => p.id);
        await prisma.paymentException.deleteMany({ where: { OR: [{ processId: { in: processIds } }, { shopifyOrderId: { startsWith: TAG } }] } });
        await prisma.auditLog.deleteMany({ where: { tableName: 'OrgMembershipProcess', affectedEntityId: { in: processIds } } });
        await deleteProcessesWithDependents(fixtureClient, { where: { id: { in: processIds } } });
        await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: homes } });
        await prisma.person.deleteMany({ where: { email: { contains: TAG } } });
        await prisma.household.deleteMany({ where: { id: { in: homes } } });
    }

    beforeAll(async () => {
        await wipe();
        restoreBoundary = await setMembershipYearBoundary();
        const board = await fixtureClient.person.create({
            data: { name: 'Board', email: `board-${TAG}@example.com`, isBoardMember: true, isHouseholdLead: true, household: { create: { name: `Board ${TAG}` } }, roles: { create: { role: 'FINANCE' } } },
        });
        boardId = board.id;
    });

    afterAll(async () => {
        await wipe();
        await restoreBoundary();
        await prisma.$disconnect();
    });

    it('a request opens a row, a new kind changes it, and a refusal closes it', async () => {
        const { processId, leadId } = await application();
        await request(processId, leadId, 'SCHOLARSHIP');
        let [row] = await requestsOf(processId);
        expect(row).toMatchObject({ kind: 'SCHOLARSHIP', year: YEAR, requestedById: leadId, outcome: null });
        await expectCopiesAgree(processId);

        await request(processId, leadId, 'PAYMENT_PLAN');
        [row] = await requestsOf(processId);
        expect(row.kind).toBe('PAYMENT_PLAN');
        await expectCopiesAgree(processId);

        mockSession.mockResolvedValue({ user: { id: boardId, isBoardMember: true, isFinance: true } });
        expect((await RefusePost(post('http://localhost/api/finance-ops/membership-payment-plans/refuse', { processId }))).status).toBe(200);
        [row] = await requestsOf(processId);
        expect(row).toMatchObject({ outcome: 'REFUSED', state: 'REFUSED', decidedById: boardId });
        expect(row.decidedAt).not.toBeNull();
        await expectCopiesAgree(processId);
    });

    it('an approval closes the request and records the certified payment it created', async () => {
        const { processId, leadId } = await application();
        await request(processId, leadId, 'PAYMENT_PLAN');
        mockSession.mockResolvedValue({ user: { id: boardId, isBoardMember: true, isFinance: true } });
        expect((await ApprovePost(post('http://localhost/api/finance-ops/membership-payment-plans', { processId, reason: 'approved' }))).status).toBe(200);

        const [req] = await requestsOf(processId);
        expect(req).toMatchObject({ outcome: 'APPROVED', decidedById: boardId, reason: 'approved' });
        const [payment] = await paymentsOf(processId);
        expect(payment).toMatchObject({ kind: 'PLAN_CERTIFIED', paying: true, planRequestId: req.id, recordedById: boardId, certificationNote: 'approved', membershipYear: YEAR, state: 'PAID' });
        await expectCopiesAgree(processId);
    });

    it('a store payment records the paying row and withdraws an open request', async () => {
        const { processId, leadId } = await application();
        await request(processId, leadId, 'UNSURE');
        const orderId = order();
        expect((await activateByProcessId(processId, orderId, { appliesToYear: YEAR })).outcome).toBe('held');

        const [payment] = await paymentsOf(processId);
        expect(payment).toMatchObject({ kind: 'STORE_ORDER', shopifyOrderId: orderId, paying: true, recordedById: null, membershipYear: YEAR });
        const [req] = await requestsOf(processId);
        expect(req.outcome).toBe('WITHDRAWN');
        await expectCopiesAgree(processId);
    });

    it('a Board member who is not finance certifies a check while a request is open: the fee is settled and the request is withdrawn', async () => {
        const { processId, leadId } = await application();
        await request(processId, leadId, 'SCHOLARSHIP');
        const certifier = await fixtureClient.person.create({
            data: { name: 'Certifier', email: `certifier-${TAG}@example.com`, isBoardMember: true, isHouseholdLead: true, household: { create: { name: `Certifier ${TAG}` } } },
        });
        await certifyPaymentPlan(processId, certifier.id, { year: YEAR, reason: 'check 1042' });

        const [payment] = await paymentsOf(processId);
        expect(payment).toMatchObject({ paying: true, recordedById: certifier.id, certificationNote: 'check 1042', planRequestId: null, state: 'PAID' });
        const [req] = await requestsOf(processId);
        expect(req.outcome).toBe('WITHDRAWN');
        await expectCopiesAgree(processId);
    });

    it('a Board grant records a grant row', async () => {
        const { processId } = await application();
        await certifyPaymentPlan(processId, boardId, { year: YEAR, grant: true, reason: 'granted' });
        const [payment] = await paymentsOf(processId);
        expect(payment).toMatchObject({ kind: 'BOARD_GRANT', paying: true, recordedById: boardId, shopifyOrderId: null, membershipYear: YEAR });
        await expectCopiesAgree(processId);
    });

    it('a duplicate gets a non-paying row with its exception, and a retried notice records nothing', async () => {
        const { processId } = await application();
        const first = order();
        const second = order();
        await activateByProcessId(processId, first, { appliesToYear: YEAR });
        const { outcome } = await activateByProcessId(processId, second, { appliesToYear: YEAR });
        expect(outcome).toBe('nothing_due');
        await raiseMembershipPaymentOutcome(outcome, { shopifyOrderId: second, processId, membershipYear: YEAR });

        const duplicate = await prisma.membershipPayment.findFirstOrThrow({ where: { shopifyOrderId: second } });
        expect(duplicate).toMatchObject({ processId, paying: false, refundOwedAt: null, membershipYear: YEAR, state: 'PAID' });
        expect(await prisma.paymentException.count({ where: { kind: 'DUPLICATE_MEMBERSHIP_PAYMENT', shopifyOrderId: second, status: 'OPEN' } })).toBe(1);

        expect((await activateByProcessId(processId, second, { appliesToYear: YEAR })).outcome).toBe('noop');
        expect(await prisma.membershipPayment.count({ where: { shopifyOrderId: second } })).toBe(1);
        await expectCopiesAgree(processId);
    });

    it('a refund marks the paying row refunded, and a late notice for the refunded order records nothing', async () => {
        const { processId } = await application();
        const refunded = order();
        await activateByProcessId(processId, refunded, { appliesToYear: YEAR });
        await recordRefund(processId, boardId, 'refunded in the store');

        const [payment] = await paymentsOf(processId);
        expect(payment).toMatchObject({ state: 'REFUNDED', refundSource: 'BOARD', refundedById: boardId, refundReason: 'refunded in the store' });
        expect(payment.refundedAt).not.toBeNull();
        await expectCopiesAgree(processId);

        const next = order();
        await activateByProcessId(processId, next, { appliesToYear: YEAR });
        expect((await activateByProcessId(processId, refunded, { appliesToYear: YEAR })).outcome).toBe('noop');
        const app = await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: processId } });
        expect(app.shopifyOrderId).toBe(next);
        await expectCopiesAgree(processId);
    });

    it('an order already recorded on another application records nothing on a second one', async () => {
        const a = await application();
        const b = await application();
        const shared = order();
        await activateByProcessId(a.processId, shared, { appliesToYear: YEAR });
        expect((await activateByProcessId(b.processId, shared, { appliesToYear: YEAR })).outcome).toBe('noop');
        expect(await paymentsOf(b.processId)).toHaveLength(0);
        await expectCopiesAgree(b.processId);
    });

    it("money on a denied household's open application is owed back; on a closed one it records nothing", async () => {
        const open = await application({ household: 'DENIED', status: 'PENDING_BG_CLEARANCE', paidAt: new Date(), shopifyOrderId: order() });
        const late = order();
        expect((await activateByProcessId(open.processId, late, { appliesToYear: YEAR })).outcome).toBe('denied');
        const owed = await prisma.membershipPayment.findFirstOrThrow({ where: { shopifyOrderId: late } });
        expect(owed).toMatchObject({ processId: open.processId, paying: false, membershipYear: YEAR });
        expect(owed.refundOwedAt).not.toBeNull();
        expect((await activateByProcessId(open.processId, late, { appliesToYear: YEAR })).outcome).toBe('denied');
        expect(await prisma.membershipPayment.count({ where: { shopifyOrderId: late } })).toBe(1);

        const nightly = order();
        await recordDeniedHouseholdOrder(open.processId, nightly);
        expect(await prisma.membershipPayment.findFirstOrThrow({ where: { shopifyOrderId: nightly } })).toMatchObject({ paying: false, membershipYear: YEAR });

        const closed = await application({ household: 'DENIED', status: 'ARCHIVED' });
        expect((await activateByProcessId(closed.processId, order(), { appliesToYear: YEAR })).outcome).toBe('denied');
        expect(await paymentsOf(closed.processId)).toHaveLength(0);
    });

    it("a denial marks a paid open application's refund owed on both copies, and the refund clears it", async () => {
        const { processId, membershipId } = await application();
        await activateByProcessId(processId, order(), { appliesToYear: YEAR });
        await prisma.$transaction(async (tx) => {
            const open = await lockOpenApplications(tx, membershipId);
            await closeHouseholdApplications(tx, open, personActor(boardId), 'deny');
        });
        const owed = await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: processId } });
        expect(owed.refundOwedAt).not.toBeNull();
        await expectCopiesAgree(processId);

        await recordRefund(processId, boardId, 'refunded after the denial');
        await expectCopiesAgree(processId);
        const [payment] = await paymentsOf(processId);
        expect(payment).toMatchObject({ state: 'REFUNDED', refundOwedAt: null });
    });

    it('a denied household is restored only after its refund, and its application derives the status it stores', async () => {
        const { processId, householdId } = await application();
        await activateByProcessId(processId, order(), { appliesToYear: YEAR });
        mockSession.mockResolvedValue({ user: { id: boardId, isBoardMember: true } });
        const households = 'http://localhost/api/membership-ops/households';
        expect((await HouseholdPost(post(households, { householdId, deny: true, reason: 'denied' }))).status).toBe(200);
        expect((await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: processId } })).refundOwedAt).not.toBeNull();
        await expectCopiesAgree(processId);

        expect((await HouseholdPost(post(households, { householdId, deny: false, reason: 'appeal upheld' }))).status).toBe(409);
        await recordRefund(processId, boardId, 'refunded after the denial');
        expect((await HouseholdPost(post(households, { householdId, deny: false, reason: 'appeal upheld' }))).status).toBe(200);

        const app = await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: processId } });
        expect(app.refundOwedAt).toBeNull();
        expect(app.derivedStatus).toBe(app.status);
        await expectCopiesAgree(processId);
    });

    it('closing an application withdraws its open request', async () => {
        const { processId, leadId } = await application();
        await request(processId, leadId, 'SCHOLARSHIP');
        await archiveApplication(processId, boardId);
        const [req] = await requestsOf(processId);
        expect(req).toMatchObject({ outcome: 'WITHDRAWN', decidedById: boardId });
        await expectCopiesAgree(processId);
    });
});
