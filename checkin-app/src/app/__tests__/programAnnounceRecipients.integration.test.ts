/**
 * @jest-environment node
 */
/**
 * Integration tests for notifyNewProgramAnnounced's recipient set — the
 * covered-member audience (isActiveOrgMemberThrough / "full duration" rule),
 * independent of the PATCH route's announceOnOpen toggle gate (covered by
 * programAnnounceNotification.integration.test.ts). Calls notifyNewProgramAnnounced
 * directly, skipping the route.
 */

jest.mock('@/lib/email', () => ({
    sendEmail: jest.fn().mockResolvedValue(true),
    runPaced: (tasks: Array<() => Promise<unknown>>) => Promise.all(tasks.map((t) => t())),
}));

import { notifyNewProgramAnnounced } from '@/lib/notifications';
import { membershipYearCycle, liveMembershipYear } from '@/lib/membership/renewal';
import { sendEmail } from '@/lib/email';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { deleteMembershipsWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';
import { applicationTracks } from '@/test-helpers/applicationTracks';

const mockSendEmail = sendEmail as jest.Mock;
const TAG = 'announce-recip-test';

describe('notifyNewProgramAnnounced recipient set (covered-member audience)', () => {
    // Integration suites share one DB, so BoardSettings row 1 may already carry a
    // boundary from another suite. The unbounded cases below require none.
    let prevBoardSettingsOuter: { orgMembershipYearBoundary: Date | null; bgRecheckMonths: number } | null = null;

    async function wipe() {
        const hhs = await prisma.household.findMany({
            where: { OR: [{ name: { contains: TAG } }, { householdMembers: { some: { email: { contains: TAG } } } }] },
            select: { id: true },
        });
        const ids = hhs.map((h) => h.id);
        if (ids.length) {
            await deleteProcessesWithDependents(fixtureClient, { where: { orgMembership: { householdId: { in: ids } } } });
            await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: ids } });
            await prisma.person.deleteMany({ where: { householdId: { in: ids } } });
            await prisma.household.deleteMany({ where: { id: { in: ids } } });
        }
        await prisma.person.deleteMany({ where: { email: { contains: TAG } } });
    }

    beforeAll(async () => {
        await wipe();

        const existing = await prisma.boardSettings.findUnique({ where: { id: 1 } });
        prevBoardSettingsOuter = existing
            ? { orgMembershipYearBoundary: existing.orgMembershipYearBoundary, bgRecheckMonths: existing.bgRecheckMonths }
            : null;
        await prisma.boardSettings.upsert({
            where: { id: 1 },
            create: { id: 1, orgMembershipYearBoundary: null },
            update: { orgMembershipYearBoundary: null },
        });

        // Covered: ACTIVE-membership household, default prefs -> included.
        await fixtureClient.person.create({
            data: {
                email: `covered-${TAG}@example.com`, name: 'Covered',
                isHouseholdLead: true,
                household: { create: { name: `Covered HH ${TAG}`, orgMembership: { create: { status: 'ACTIVE', memberSince: new Date() } } } },
            },
        });

        // Uncovered: no orgMembership at all -> fails ACTIVE_ORG_MEMBER_PERSON_WHERE.
        await fixtureClient.person.create({
            data: { email: `uncovered-${TAG}@example.com`, name: 'Uncovered', isHouseholdLead: true, household: { create: { name: `Uncovered HH ${TAG}` } } },
        });

        // Opted-out: covered household, but notifyNewPrograms:false.
        await fixtureClient.person.create({
            data: {
                email: `optedout-${TAG}@example.com`, name: 'OptedOut',
                notificationSettings: { notifyNewPrograms: false },
                isHouseholdLead: true,
                household: { create: { name: `OptedOut HH ${TAG}`, orgMembership: { create: { status: 'ACTIVE', memberSince: new Date() } } } },
            },
        });
    });

    afterAll(async () => {
        await wipe();
        if (prevBoardSettingsOuter) {
            await prisma.boardSettings.update({ where: { id: 1 }, data: prevBoardSettingsOuter });
        } else {
            await prisma.boardSettings.delete({ where: { id: 1 } }).catch(() => {});
        }
    });

    beforeEach(() => {
        mockSendEmail.mockClear();
    });

    it('includes covered+opted-in live members, excludes uncovered/opted-out, with no date boundary configured', async () => {
        await notifyNewProgramAnnounced({ name: 'Robotics Recip Test', endAt: new Date('2026-12-01'), appliesToYear: 2026 });

        const recipients = mockSendEmail.mock.calls.map((c) => c[0]);
        expect(recipients).toContain(`covered-${TAG}@example.com`);
        expect(recipients).not.toContain(`uncovered-${TAG}@example.com`);
        expect(recipients).not.toContain(`optedout-${TAG}@example.com`);
    });

    // "Full duration" gate: a household settled for the live membership year
    // is valid only through the boundary that closes it. One boundary config
    // (Aug 1, via BoardSettings row 1, which the outer beforeAll leaves unset)
    // exercises both sides: a program ending after that boundary excludes the
    // household, a program ending before it includes the SAME household.
    describe('expired-at-midyear boundary', () => {
        let prevBoardSettings: { orgMembershipYearBoundary: Date | null; bgRecheckMonths: number } | null = null;
        const AUG1 = new Date(Date.UTC(2020, 7, 1)); // only month/day matter to membershipYearCycle()
        // Both program dates are derived from the boundary the code will actually
        // compute, never hardcoded: a literal date silently swaps the two cases
        // once the real clock passes it.
        const boundary = membershipYearCycle(AUG1, new Date()).cycleEnd;
        const ENDS_AFTER_BOUNDARY = new Date(boundary.getTime() + 30 * 24 * 60 * 60 * 1000);
        const ENDS_BEFORE_BOUNDARY = new Date((Date.now() + boundary.getTime()) / 2);

        beforeAll(async () => {
            const existing = await prisma.boardSettings.findUnique({ where: { id: 1 } });
            prevBoardSettings = existing
                ? { orgMembershipYearBoundary: existing.orgMembershipYearBoundary, bgRecheckMonths: existing.bgRecheckMonths }
                : null;
            await prisma.boardSettings.upsert({
                where: { id: 1 },
                create: { id: 1, orgMembershipYearBoundary: AUG1 },
                update: { orgMembershipYearBoundary: AUG1 },
            });
            // Settle the covered household for the live year; without a paid process it has bought
            // nothing and reads as lapsed once the boundary passes.
            await fixtureClient.orgMembershipProcess.create({
                data: {
                    kind: 'INITIAL', membershipYear: liveMembershipYear(AUG1, new Date()), ...applicationTracks('INITIAL', 'ACTIVE'), paidAt: new Date(), stageEnteredAt: new Date(), appliesToYear: liveMembershipYear(AUG1, new Date()),
                    orgMembership: { connect: { householdId: (await prisma.household.findFirstOrThrow({ where: { name: `Covered HH ${TAG}` }, select: { id: true } })).id } },
                },
            });
        });

        afterAll(async () => {
            if (prevBoardSettings) {
                await prisma.boardSettings.update({ where: { id: 1 }, data: prevBoardSettings });
            } else {
                await prisma.boardSettings.delete({ where: { id: 1 } }).catch(() => {});
            }
        });

        it('excludes the covered household when the program ends AFTER the boundary (unrenewed)', async () => {
            await notifyNewProgramAnnounced({ name: 'Robotics Past Boundary', endAt: ENDS_AFTER_BOUNDARY, appliesToYear: boundary.getUTCFullYear() });
            const recipients = mockSendEmail.mock.calls.map((c) => c[0]);
            expect(recipients).not.toContain(`covered-${TAG}@example.com`);
        });

        it('includes the SAME covered household when the program ends BEFORE the boundary', async () => {
            await notifyNewProgramAnnounced({ name: 'Robotics Before Boundary', endAt: ENDS_BEFORE_BOUNDARY, appliesToYear: boundary.getUTCFullYear() - 1 });
            const recipients = mockSendEmail.mock.calls.map((c) => c[0]);
            expect(recipients).toContain(`covered-${TAG}@example.com`);
        });
    });
});
