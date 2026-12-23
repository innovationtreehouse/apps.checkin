/**
 * @jest-environment node
 */
/**
 * Integration tests for GET /api/notifications — role-relevant in-app counts,
 * namespaced by domain (membership today).
 */

import { GET as NOTIFS } from '@/app/api/notifications/route';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { roleRows } from '@/lib/dev/fixtureRoles';
import { getServerSession } from 'next-auth/next';
import { TEST_MEMBERSHIP_YEAR } from '@/test-helpers/membershipYear';
import { deleteMembershipsWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';
import { applicationTracks } from '@/test-helpers/applicationTracks';
import { householdWithLead } from '@/test-helpers/householdLead';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));

const TAG = 'notif-test';

function as(id: number, roles: { isBackgroundCheckReviewer?: boolean; isBoardMember?: boolean; isSysadmin?: boolean } = {}) {
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id, isSysadmin: false, isBoardMember: false, isBackgroundCheckReviewer: false, ...roles } });
}
const req = () => new Request('http://localhost:4000/x') as never;

describe('Membership notifications API', () => {
    let reviewerId: number, boardId: number, plainId: number;

    async function wipe() {
        const hhs = await prisma.household.findMany({ where: { OR: [{ name: { contains: TAG } }, { householdMembers: { some: { email: { contains: TAG } } } }] }, select: { id: true } });
        const ids = hhs.map((h) => h.id);
        if (ids.length) {
            await deleteProcessesWithDependents(fixtureClient, { where: { OR: [{ orgMembership: { householdId: { in: ids } } }, { requestedForHouseholdId: { in: ids } }] } });
            await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: ids } });
            await prisma.person.deleteMany({ where: { householdId: { in: ids } } });
            await prisma.household.deleteMany({ where: { id: { in: ids } } });
        }
        await prisma.person.deleteMany({ where: { household: { householdMembers: { some: { email: { contains: TAG } } } } } });
        await prisma.paymentException.deleteMany({ where: { evidence: TAG } });
    }

    beforeAll(async () => {
        await wipe();
        reviewerId = (await fixtureClient.person.create({ data: { email: `rev-${TAG}@example.com`, name: 'Rev', isBackgroundCheckReviewer: true, roles: roleRows({ isBackgroundCheckReviewer: true }), isHouseholdLead: true, household: { create: { name: `Rev HH ${TAG}` } } } })).id;
        boardId = (await fixtureClient.person.create({ data: { email: `board-${TAG}@example.com`, name: 'Board', isBoardMember: true, roles: roleRows({ isBoardMember: true }), isHouseholdLead: true, household: { create: { name: `Board HH ${TAG}` } } } })).id;
        plainId = (await fixtureClient.person.create({ data: { email: `plain-${TAG}@example.com`, name: 'Plain', householdId: await householdWithLead(fixtureClient, { name: `Plain HH ${TAG}` }) } })).id;

        // A check review a household's consent opened, awaiting review (eligible for the reviewer — different household).
        const appHh = await prisma.household.create({ data: { name: `App HH ${TAG}` } });
        await fixtureClient.person.create({ data: { name: 'App Lead', email: `applead-${TAG}@example.com`, householdId: appHh.id, isHouseholdLead: true } });
        await fixtureClient.orgMembershipProcess.create({ data: { kind: 'PERSON_BG', requestedForHouseholdId: appHh.id, ...applicationTracks('PERSON_BG', 'PENDING_BG_REVIEW'), bgConsentAt: new Date() } });

        // A blocked application (for the board).
        const blkHh = await prisma.household.create({ data: { name: `Blk HH ${TAG}` } });
        const m2 = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: blkHh.id, status: 'NONE' } });
        await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: m2.id, kind: 'INITIAL', membershipYear: TEST_MEMBERSHIP_YEAR, ...applicationTracks('INITIAL', 'BLOCKED') } });

        // An open payment problem (for the Board only).
        await prisma.paymentException.create({ data: { kind: 'ACTIVE_WITHOUT_PAYMENT', evidence: TAG } });
    });

    afterAll(async () => {
        await wipe();
        await prisma.$disconnect();
    });

    it('a reviewer sees their pending review count', async () => {
        as(reviewerId, { isBackgroundCheckReviewer: true });
        const data = await (await NOTIFS(req())).json();
        expect(data.membership.pendingReviews).toBeGreaterThanOrEqual(1);
        expect(data.membership.blocked).toBe(0); // not board
    });

    it('a board member sees the blocked count and (as an implicit reviewer) pending reviews', async () => {
        as(boardId, { isBoardMember: true });
        const data = await (await NOTIFS(req())).json();
        expect(data.membership.blocked).toBeGreaterThanOrEqual(1);
        expect(data.membership.pendingReviews).toBeGreaterThanOrEqual(1); // board is an implicit reviewer
        expect(data.membership.openPaymentExceptions).toBeGreaterThanOrEqual(1);
    });

    it('a sysadmin off the Board sees the blocked count but no payment problems', async () => {
        as(plainId, { isSysadmin: true });
        const data = await (await NOTIFS(req())).json();
        expect(data.membership.blocked).toBeGreaterThanOrEqual(1);
        expect(data.membership.openPaymentExceptions).toBe(0);
    });

    it('a plain user sees nothing', async () => {
        as(plainId);
        const data = await (await NOTIFS(req())).json();
        // Exact shape on purpose: a plain user must see every count at zero, and a
        // new board-only count added later must fail here until it's zeroed for them.
        expect(data).toEqual({
            membership: { pendingReviews: 0, blocked: 0, openPaymentExceptions: 0 },
            emergencyContacts: { householdsMissingValidContact: 0 },
        });
    });
});
