/**
 * @jest-environment node
 */
/**
 * A payment-plan request belongs to one stay at PENDING_PAYMENT. Whatever moves the
 * application on ends the request, so a later return to PENDING_PAYMENT never puts
 * it back on the Board's queue or the family's page.
 */
import { GET as queueGet } from '@/app/api/finance-ops/membership-payment-plans/route';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { roleRows } from '@/lib/dev/fixtureRoles';
import { activateByProcessId } from '@/lib/membership/payment';
import { grantMembership } from '@/lib/membership/grant';
import { recordRefund } from '@/lib/membership/refund';
import { attest, boardResetReview } from '@/lib/membership/review';
import { archiveApplication, closeHouseholdApplications, lockOpenApplications, unarchiveApplication } from '@/lib/membership/archive';
import { personActor } from '@/lib/auditActor';

import { TEST_MEMBERSHIP_YEAR } from '@/test-helpers/membershipYear';
import { deleteMembershipsWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';
import { applicationTracks } from '@/test-helpers/applicationTracks';
jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/email');
jest.mock('@/lib/finance/reconcile/liveOrder', () => ({
    recordUnreportedReversal: jest.fn().mockResolvedValue(undefined),
    recordUnreportedReversalOnProcess: jest.fn().mockResolvedValue(undefined),
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const mockSession = require('next-auth/next').getServerSession;

const TAG = 'payment-plan-flag-test';

describe('payment-plan request ends when the application moves on', () => {
    let boardId: number;
    let secondBoardId: number;
    let seq = 0;

    async function requestedProcess(fields: { bgConsentAt?: Date; bgClearedAt?: Date } = { bgConsentAt: new Date() }) {
        const household = await prisma.household.create({ data: { name: `Family ${seq++} ${TAG}` } });
        const adult = await fixtureClient.person.create({ data: { name: 'Adult', email: `adult-${seq}-${TAG}@example.com`, householdId: household.id } });
        await prisma.person.update({ where: { id: adult.id }, data: { isHouseholdLead: true } });
        const membership = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: household.id, status: 'NONE', isVolunteerFamily: false } });
        const process = await fixtureClient.orgMembershipProcess.create({
            data: { orgMembershipId: membership.id, kind: 'INITIAL', membershipYear: TEST_MEMBERSHIP_YEAR, ...applicationTracks('INITIAL', 'PENDING_PAYMENT'), contractSignedAt: new Date(), isPaymentPlanRequested: true, ...fields },
        });
        return { processId: process.id, householdId: household.id, orgMembershipId: membership.id, adultId: adult.id };
    }

    /** The check review the household's consent opened. */
    const reviewOf = async (householdId: number) =>
        (await fixtureClient.orgMembershipProcess.create({ data: { kind: 'PERSON_BG', requestedForHouseholdId: householdId, ...applicationTracks('PERSON_BG', 'PENDING_BG_REVIEW'), bgConsentAt: new Date() } })).id;

    async function queueIds() {
        mockSession.mockResolvedValue({ user: { id: boardId, isBoardMember: true } });
        const res = await queueGet(new Request('http://localhost/api/finance-ops/membership-payment-plans') as unknown as import('next/server').NextRequest);
        expect(res.status).toBe(200);
        return (await res.json()).OrgMembershipProcess.map((r: { id: number }) => r.id);
    }

    async function expectNoOpenRequest(processId: number) {
        const row = await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: processId } });
        expect(row.status).toBe('PENDING_PAYMENT');
        expect(row.isPaymentPlanRequested).toBe(false);
        expect(await queueIds()).not.toContain(processId);
    }

    async function wipe() {
        const households = await prisma.household.findMany({ where: { name: { contains: TAG } }, select: { id: true } });
        const ids = households.map((h) => h.id);
        const processes = await prisma.orgMembershipProcess.findMany({ where: { OR: [{ orgMembership: { householdId: { in: ids } } }, { requestedForHouseholdId: { in: ids } }] }, select: { id: true } });
        const processIds = processes.map((p) => p.id);
        await prisma.backgroundCheckAttestation.deleteMany({ where: { processId: { in: processIds } } });
        await prisma.auditLog.deleteMany({ where: { tableName: 'OrgMembershipProcess', affectedEntityId: { in: processIds } } });
        await deleteProcessesWithDependents(fixtureClient, { where: { id: { in: processIds } } });
        await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: ids } });
        const people = await prisma.person.findMany({ where: { householdId: { in: ids } }, select: { id: true } });
        await prisma.auditLog.deleteMany({ where: { actorId: { in: people.map((p) => p.id) } } });
        await prisma.person.deleteMany({ where: { householdId: { in: ids } } });
        await prisma.household.deleteMany({ where: { id: { in: ids } } });
    }

    beforeAll(async () => {
        await wipe();
        const board = await fixtureClient.person.create({
            data: { name: 'Flag Board', email: `board-${TAG}@example.com`, isBoardMember: true, roles: roleRows({ isBoardMember: true }), isHouseholdLead: true, household: { create: { name: `Board ${TAG}` } } },
        });
        boardId = board.id;
        const secondBoard = await fixtureClient.person.create({
            data: { name: 'Flag Board Two', email: `board2-${TAG}@example.com`, isBoardMember: true, roles: roleRows({ isBoardMember: true }), isHouseholdLead: true, household: { create: { name: `Board Two ${TAG}` } } },
        });
        secondBoardId = secondBoard.id;
    });

    afterAll(async () => {
        await wipe();
        await prisma.$disconnect();
    });

    it('pay in Shopify, then refund: no request returns', async () => {
        const { processId } = await requestedProcess();
        const { outcome } = await activateByProcessId(processId, `order-${TAG}-${processId}`, { appliesToYear: null });
        expect(outcome).toBe('held');
        await recordRefund(processId, boardId, 'refunded in Shopify');
        await expectNoOpenRequest(processId);
    });

    it('Board grant, then refund: no request returns', async () => {
        const { processId, householdId } = await requestedProcess();
        await grantMembership(householdId, { actorId: boardId, reason: 'grant' }, 2026, 'NONE');
        await recordRefund(processId, boardId, 'grant undone');
        await expectNoOpenRequest(processId);
    });

    it('rejection, then Board reset: no request returns', async () => {
        const { processId, householdId, adultId } = await requestedProcess();
        const reviewId = await reviewOf(householdId);
        await attest(boardId, reviewId, { result: 'REJECT', note: 'concerning', subjectPersonIds: [adultId] });
        await boardResetReview(reviewId, boardId, { reason: 'second look' });
        await expectNoOpenRequest(processId);
    });

    it('rejection, then the rejector changes to approve: no request returns', async () => {
        const { processId, householdId, adultId } = await requestedProcess();
        const reviewId = await reviewOf(householdId);
        await attest(boardId, reviewId, { result: 'REJECT', note: 'concerning', subjectPersonIds: [adultId] });
        await attest(boardId, reviewId, { result: 'APPROVE' });
        await expectNoOpenRequest(processId);
    });

    it('close, then reopen: no request returns', async () => {
        const { processId } = await requestedProcess();
        await archiveApplication(processId, boardId);
        await unarchiveApplication(processId, boardId);
        await expectNoOpenRequest(processId);
    });

    it('a denial closing the application ends the request', async () => {
        const { processId, orgMembershipId } = await requestedProcess();
        await prisma.$transaction(async (tx) => closeHouseholdApplications(tx, await lockOpenApplications(tx, orgMembershipId), personActor(boardId), 'deny'));
        await unarchiveApplication(processId, boardId);
        await expectNoOpenRequest(processId);
    });

    it('a row already paid with the flag still set loses it when refunded', async () => {
        const { processId } = await requestedProcess();
        await fixtureClient.orgMembershipProcess.update({ where: { id: processId }, data: { ...applicationTracks('INITIAL', 'PENDING_BG_CLEARANCE'), paidAt: new Date() } });
        await recordRefund(processId, boardId, 'refunded in Shopify');
        await expectNoOpenRequest(processId);
    });

    it('a real open request stays listed through what leaves it at PENDING_PAYMENT', async () => {
        const { processId, householdId, adultId } = await requestedProcess();
        const reviewId = await reviewOf(householdId);
        await activateByProcessId(processId, `order-noitem-${TAG}-${processId}`, null);
        await attest(boardId, reviewId, { result: 'APPROVE', subjectPersonIds: [adultId] });
        await boardResetReview(reviewId, boardId, { reason: 'misclick' });

        const row = await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: processId } });
        expect(row.status).toBe('PENDING_PAYMENT');
        expect(row.isPaymentPlanRequested).toBe(true);
        expect(await queueIds()).toContain(processId);
    });

    it('a check cleared by two reviewers keeps the open request', async () => {
        const { processId, householdId, adultId } = await requestedProcess();
        const reviewId = await reviewOf(householdId);
        await attest(boardId, reviewId, { result: 'APPROVE', subjectPersonIds: [adultId] });
        await attest(secondBoardId, reviewId, { result: 'APPROVE' });
        expect((await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: reviewId } })).bgClearedAt).not.toBeNull();

        const row = await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: processId } });
        expect(row.status).toBe('PENDING_PAYMENT');
        expect(row.isPaymentPlanRequested).toBe(true);
        expect(await queueIds()).toContain(processId);
    });
});
