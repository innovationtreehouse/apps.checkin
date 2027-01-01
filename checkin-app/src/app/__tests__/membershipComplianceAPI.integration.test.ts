/**
 * @jest-environment node
 */
/**
 * Integration tests for the read-only Membership Compliance dashboard. Asserts each
 * out-of-compliance bucket surfaces with the right reason tag, a fresh ACTIVE household
 * does not, a household is judged at the start of the year its application paid for,
 * and a non-board user is forbidden. The household and disputed-check lists are read
 * once through GET /api/membership-audit/compliance; the other cases call the library.
 */

import { GET } from '@/app/api/membership-audit/compliance/route';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { orgToday } from '@/lib/appSettings';
import { loadCompliancePolicy } from '@/lib/membership/compliance/policy';
import { peopleOwingCheck } from '@/lib/membership/compliance/people';
import { complianceReport } from '@/lib/membership/compliance/report';
import { liveMembershipYear } from '@/lib/membership/renewal';
import { membershipYearStart } from '@/lib/programYear';
import { snapshotBoardSettings } from '@/test-helpers/boardSettings';
import { getServerSession } from 'next-auth/next';
import { testMembershipYear } from '@/test-helpers/membershipYear';
import { deleteMembershipsWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';
import { applicationTracks } from '@/test-helpers/applicationTracks';
import { householdWithLead } from '@/test-helpers/householdLead';

jest.mock('next-auth/next', () => ({
    getServerSession: jest.fn(),
}));

const TAG = 'compliance-api-test';
const RECHECK_MONTHS = 12;
const BOUNDARY = new Date('2000-06-01');
const FIXTURE_YEAR = testMembershipYear(BOUNDARY);
const DAY = 86_400_000;

function get() {
    return GET(new Request('http://localhost:4000/api/membership-audit/compliance', {
        method: 'GET',
    }) as unknown as import('next/server').NextRequest);
}

/** Household with one lead person; optional lastBackgroundCheck on the lead. */
async function makeHousehold(slug: string, lastBackgroundCheck: Date | null) {
    const household = await prisma.household.create({ data: { name: `${TAG} ${slug}` } });
    await fixtureClient.person.create({
        data: {
            email: `${slug}-${TAG}@example.com`,
            name: `${slug} lead`,
            phone: '5551234567',
            isHouseholdLead: true, householdId: household.id,
            lastBackgroundCheck,
        },
    });
    return household.id;
}

describe('membership compliance report', () => {
    let boardId: number;
    let staleId: number;
    let freshId: number;
    let revokedId: number;
    let deniedId: number;
    let stuckId: number;
    let disputedHhId: number;
    let disputedPersonId: number;
    let paidId: number;
    let secondLeadId: number;
    let restoreBoardSettings: () => Promise<void> = async () => {};

    const cleanup = async () => {
        const hhs = await prisma.household.findMany({ where: { name: { contains: TAG } }, select: { id: true } });
        const hhIds = hhs.map(h => h.id);
        const ms = await prisma.orgMembership.findMany({ where: { householdId: { in: hhIds } }, select: { id: true } });
        await deleteProcessesWithDependents(fixtureClient, { where: { OR: [{ orgMembershipId: { in: ms.map(m => m.id) } }, { subjectPerson: { householdId: { in: hhIds } } }] } });
        await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: hhIds } });
        await prisma.person.deleteMany({ where: { OR: [{ email: { contains: TAG } }, { householdId: { in: hhIds } }] } });
        await prisma.household.deleteMany({ where: { id: { in: hhIds } } });
    };

    beforeAll(async () => {
        await cleanup();

        // Configure a real recheck window + boundary so the STALE_BG bucket is active.
        restoreBoardSettings = await snapshotBoardSettings();
        await prisma.boardSettings.upsert({
            where: { id: 1 },
            create: { id: 1, bgRecheckMonths: RECHECK_MONTHS, orgMembershipYearBoundary: BOUNDARY },
            update: { bgRecheckMonths: RECHECK_MONTHS, orgMembershipYearBoundary: BOUNDARY },
        });

        const board = await fixtureClient.person.create({
            data: { email: `board-${TAG}@example.com`, name: 'Board Actor', isBoardMember: true, householdId: await householdWithLead(fixtureClient, { name: `${TAG} board` }) },
        });
        boardId = board.id;

        // ACTIVE + lead check 5 years old → STALE_BG.
        staleId = await makeHousehold('stale', new Date('2021-01-01'));
        await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: staleId, status: 'ACTIVE' } });

        // ACTIVE + lead check today → fresh, must NOT appear.
        freshId = await makeHousehold('fresh', new Date());
        await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: freshId, status: 'ACTIVE' } });

        // ACTIVE, lead check today, but a second adult's check review is rejected → BG_DISPUTED
        // (the household no longer qualifies), not STALE_BG, and the adult is listed as disputed.
        disputedHhId = await makeHousehold('disputed', new Date());
        await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: disputedHhId, status: 'ACTIVE' } });
        const spouse = await fixtureClient.person.create({ data: { email: `spouse-${TAG}@example.com`, name: 'Disputed spouse', householdId: disputedHhId } });
        disputedPersonId = spouse.id;
        await fixtureClient.orgMembershipProcess.create({ data: { kind: 'PERSON_BG', ...applicationTracks('PERSON_BG', 'BLOCKED'), subjectPersonId: spouse.id, bgConsentAt: new Date() } });

        // ACTIVE, paid for the live year; one lead's check is valid at that year's start
        // but not at the next boundary, and the second lead has none → covered.
        const liveYear = liveMembershipYear(BOUNDARY, new Date())!;
        const validFrom = new Date(membershipYearStart(BOUNDARY, liveYear));
        validFrom.setUTCMonth(validFrom.getUTCMonth() - RECHECK_MONTHS);
        paidId = await makeHousehold('paid', new Date(validFrom.getTime() + 30 * DAY));
        const paidMembership = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: paidId, status: 'ACTIVE' } });
        await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: paidMembership.id, kind: 'INITIAL', membershipYear: liveYear, ...applicationTracks('INITIAL', 'ACTIVE'), appliesToYear: liveYear } });
        const second = await fixtureClient.person.create({ data: { email: `second-${TAG}@example.com`, name: 'Second lead', isHouseholdLead: true, householdId: paidId, dateOfBirth: new Date('1980-01-01') } });
        secondLeadId = second.id;

        // REVOKED or DENIED with nothing else → must NOT appear.
        revokedId = await makeHousehold('revoked', new Date());
        await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: revokedId, status: 'REVOKED' } });
        deniedId = await makeHousehold('denied', new Date());
        await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: deniedId, status: 'DENIED' } });

        // Process parked at PENDING_BG_CLEARANCE.
        stuckId = await makeHousehold('stuck', new Date());
        const stuckMembership = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: stuckId, status: 'NONE' } });
        await fixtureClient.orgMembershipProcess.create({
            data: { orgMembershipId: stuckMembership.id, kind: 'INITIAL', membershipYear: FIXTURE_YEAR, ...applicationTracks('INITIAL', 'PENDING_BG_CLEARANCE') },
        });
    });

    afterAll(async () => {
        await cleanup();
        await restoreBoardSettings();
    });

    it('lists each out-of-compliance household with correct reason tags and excludes fresh, revoked and denied ones', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });

        const res = await get();
        expect(res.status).toBe(200);
        const { households } = await res.json();
        const byId = new Map<number, { reasons: string[]; lastBackgroundCheck: string | null }>(
            households.map((h: { id: number; reasons: string[]; lastBackgroundCheck: string | null }) => [h.id, h]),
        );

        expect(byId.get(staleId)?.reasons).toContain('STALE_BG');
        expect(byId.get(staleId)?.lastBackgroundCheck).not.toBeNull();
        expect(byId.get(stuckId)?.reasons).toContain('STUCK_BG_CLEARANCE');
        expect(byId.has(freshId)).toBe(false);
        expect(byId.has(revokedId)).toBe(false);
        expect(byId.has(deniedId)).toBe(false);
        expect(byId.get(disputedHhId)?.reasons).toEqual(['BG_DISPUTED']);
    });

    it('covers a household by one lead checked for the year it paid for, and lists neither lead', async () => {
        const today = await orgToday(new Date());
        const { households } = await complianceReport(prisma, { today, bgClearedSince: null, viewerReviewsChecks: true });
        const { needingCheck } = await peopleOwingCheck(prisma, await loadCompliancePolicy(prisma, today));
        expect(households.some((h) => h.id === paidId)).toBe(false);
        expect(needingCheck.some((p) => p.householdId === paidId)).toBe(false);
        expect(needingCheck.some((p) => p.personId === secondLeadId)).toBe(false);
    });

    it('lists a person whose check is disputed under BG_DISPUTED, and nobody undisputed', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });

        const { peopleWithDisputedCheck } = await (await get()).json();
        const ours = peopleWithDisputedCheck.filter((p: { name: string }) => p.name.includes('Disputed spouse') || p.name.includes('lead'));
        expect(ours).toEqual([expect.objectContaining({ personId: disputedPersonId, householdId: disputedHhId, reason: 'BG_DISPUTED' })]);
    });

    it('forbids a non-board user', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: false } });
        const res = await get();
        expect(res.status).toBe(403);
    });

    it('rejects an anonymous caller', async () => {
        (getServerSession as jest.Mock).mockResolvedValue(null);
        const res = await get();
        expect(res.status).toBe(401);
    });
});
