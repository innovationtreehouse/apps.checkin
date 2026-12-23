/**
 * @jest-environment node
 */
/**
 * Integration coverage for the supervising-adult test against a
 * real Postgres — the half the unit tests mock away is the query itself: the
 * nested membership filter, and the participant-seat probe's "a meeting of the
 * programme is under way now".
 *
 * Also drives the two surfaces that consume it end to end: the departure
 * interrupt ladder (processCheckout) and the compliance banner
 * (getFullAttendance).
 */
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { sendEmail } from '@/lib/email';
import { getFullAttendance, invalidateAttendanceCache } from '@/lib/getFullAttendance';
import { processCheckin, processCheckout, type ScanOutcome } from '@/lib/attendance/scan';
import { toResponse } from '@/app/api/scan/scanResponse';
import { supervisingAdultCount, supervisingAdultVisits } from '@/lib/supervision';
import type { Person } from '@/generated/prisma/client';
import { orgToday } from '@/lib/appSettings';
import { deleteMembershipsWithDependents } from '@/test-helpers/membershipCleanup';
import { fixtureProgramName } from '@/test-helpers/programName';
import { createFixtureLeader, deleteFixtureLeader } from '@/test-helpers/programLeader';
import { householdWithLead } from '@/test-helpers/householdLead';

/** A scan service's outcome as the kiosk receives it. */
const wire = async (outcome: Promise<ScanOutcome>) => toResponse(await outcome, { signedRequest: true });

jest.mock('@/lib/notifications', () => ({
    sendCheckinNotifications: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('@/lib/email', () => ({ ...jest.requireActual('@/lib/email'), sendEmail: jest.fn().mockResolvedValue(true) }));

const TAG = 'supervision-test';
const HOUR = 60 * 60 * 1000;
const CLEARED = new Date('2026-06-01');
/** A recheck policy under which CLEARED stays valid for years. */
const POLICY = { bgRecheckMonths: 120, orgMembershipYearBoundary: new Date('2000-08-01') };

let programLeaderId: number;
beforeAll(async () => { programLeaderId = await createFixtureLeader(fixtureClient, 'Supervision Leader'); });
afterAll(() => deleteFixtureLeader(fixtureClient, programLeaderId));

describe('supervising adults (integration)', () => {
    const people: Record<string, Person> = {};
    const householdIds: number[] = [];
    const programIds: number[] = [];
    let savedSettings: { bgRecheckMonths: number; orgMembershipYearBoundary: Date | null } | null = null;

    /** A cleared adult of their own ACTIVE member household. */
    async function makeAdult(key: string, opts: { isKeyholder?: boolean; cleared?: boolean } = {}) {
        const person = await fixtureClient.person.create({
            data: {
                name: key,
                email: `${key}-${TAG}@example.com`,
                isDeclaredAdult: true,
                isKeyholder: opts.isKeyholder ?? false,
                lastBackgroundCheck: opts.cleared === false ? null : CLEARED,
                isHouseholdLead: true,
                household: { create: { name: `${key} HH ${TAG}` } },
            },
        });
        await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: person.householdId, status: 'ACTIVE' } });
        householdIds.push(person.householdId);
        people[key] = person;
        return person;
    }

    /** A second adult inside an existing person's household. */
    async function makeHouseholdMate(key: string, ofKey: string) {
        people[key] = await fixtureClient.person.create({
            data: {
                name: key,
                email: `${key}-${TAG}@example.com`,
                isDeclaredAdult: true,
                lastBackgroundCheck: CLEARED,
                householdId: people[ofKey].householdId,
            },
        });
        return people[key];
    }

    async function enrol(key: string, programId: number) {
        await fixtureClient.programParticipant.create({
            data: { programId, personId: people[key].id, status: 'ACTIVE', pendingSince: null },
        });
    }

    const checkIn = (key: string) =>
        prisma.visit.create({ data: { personId: people[key].id, arrivedAt: new Date() } });

    beforeAll(async () => {
        const prev = await prisma.boardSettings.findUnique({ where: { id: 1 } });
        savedSettings = prev ? { bgRecheckMonths: prev.bgRecheckMonths, orgMembershipYearBoundary: prev.orgMembershipYearBoundary } : null;
        await prisma.boardSettings.upsert({ where: { id: 1 }, create: { id: 1, ...POLICY }, update: POLICY });

        await makeAdult('ann', { isKeyholder: true });
        await makeHouseholdMate('al', 'ann');
        await makeAdult('ben');
        await makeAdult('cal');
        await makeAdult('dee');
        await makeAdult('gil');
        await makeAdult('eve', { cleared: false });

        people.fay = await fixtureClient.person.create({
            data: {
                name: 'fay',
                email: `fay-${TAG}@example.com`,
                dateOfBirth: new Date('2015-01-01'),
                householdId: await householdWithLead(fixtureClient, { name: `fay HH ${TAG}` }),
            },
        });
        householdIds.push(people.fay.householdId);

        // Meeting now: one event brackets now.
        const byEvent = await prisma.program.create({ data: { leadMentorId: programLeaderId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName(`Event Prog ${TAG}`) } });
        programIds.push(byEvent.id);
        await prisma.event.create({
            data: {
                name: `Now ${TAG}`,
                programId: byEvent.id,
                startAt: new Date(Date.now() - HOUR),
                endAt: new Date(Date.now() + HOUR),
            },
        });
        await enrol('dee', byEvent.id);

        // Between meetings: RUNNING, its dates cover today, its only meeting is over.
        const byDates = await prisma.program.create({
            data: {
                leadMentorId: programLeaderId,
                appliesToYear: 2026,
                ...fixtureProgramName(`Dates Prog ${TAG}`),
                phase: 'RUNNING',
                startAt: new Date(Date.now() - 30 * 24 * HOUR),
                endAt: new Date(Date.now() + 30 * 24 * HOUR),
            },
        });
        programIds.push(byDates.id);
        await prisma.event.create({
            data: {
                name: `Earlier ${TAG}`,
                programId: byDates.id,
                startAt: new Date(Date.now() - 3 * HOUR),
                endAt: new Date(Date.now() - 2 * HOUR),
            },
        });
        await enrol('gil', byDates.id);
    });

    /** Only this suite's rows: a bare deleteMany({}) wipes every other suite's visits too. */
    const ownIds = () => Object.values(people).map(p => p.id);

    beforeEach(async () => {
        await prisma.visit.deleteMany({ where: { personId: { in: ownIds() } } });
    });

    afterAll(async () => {
        const ids = ownIds();
        await prisma.visit.deleteMany({ where: { personId: { in: ids } } });
        await fixtureClient.programParticipant.deleteMany({ where: { programId: { in: programIds } } });
        await prisma.event.deleteMany({ where: { programId: { in: programIds } } });
        await prisma.program.deleteMany({ where: { id: { in: programIds } } });
        await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: householdIds } });
        await prisma.person.deleteMany({ where: { household: { householdMembers: { some: { id: { in: ids } } } } } });
        await prisma.household.deleteMany({ where: { id: { in: householdIds } } });
        // A row this suite created must go, or its policy leaks into suites that expect none.
        if (savedSettings) {
            await prisma.boardSettings.update({ where: { id: 1 }, data: savedSettings });
        } else {
            await prisma.boardSettings.delete({ where: { id: 1 } }).catch(() => {});
        }
    });

    const count = async () => supervisingAdultCount(await supervisingAdultVisits(prisma, await orgToday()));

    describe('the test itself', () => {
        it('counts cleared adults of ACTIVE member households, one per household', async () => {
            await checkIn('ann');
            await checkIn('al');
            await checkIn('ben');

            expect(await count()).toBe(2);
        });

        it('never counts an adult holding a seat on a programme meeting now', async () => {
            await checkIn('ann');
            await checkIn('dee');

            expect(await count()).toBe(1);
        });

        it('counts a participant whose programme is between meetings', async () => {
            await checkIn('ann');
            await checkIn('gil');

            expect(await count()).toBe(2);
        });

        it('never counts an adult with no background check on file', async () => {
            await checkIn('ann');
            await checkIn('eve');

            expect(await count()).toBe(1);
        });

        it('never counts a youth', async () => {
            await checkIn('ann');
            await checkIn('fay');

            expect(await count()).toBe(1);
        });

        it('counts no one while the board has set no recheck policy', async () => {
            await checkIn('ann');
            await checkIn('ben');
            await prisma.boardSettings.update({ where: { id: 1 }, data: { bgRecheckMonths: 0 } });
            try {
                expect(await count()).toBe(0);
            } finally {
                await prisma.boardSettings.update({ where: { id: 1 }, data: POLICY });
            }
        });
    });

    describe('the compliance banner', () => {
        it('is clear when two supervising adults cover an unaccompanied youth', async () => {
            await checkIn('ann');
            await checkIn('ben');
            await checkIn('fay');

            expect((await getFullAttendance()).safety.isTwoDeepViolation).toBe(false);
        });

        it('fires when the second adult is a programme participant, not a supervisor', async () => {
            await checkIn('ann');
            await checkIn('dee');
            await checkIn('fay');

            expect((await getFullAttendance()).safety.isTwoDeepViolation).toBe(true);
        });

        it('fires when the two adults share a household', async () => {
            await checkIn('ann');
            await checkIn('al');
            await checkIn('fay');

            expect((await getFullAttendance()).safety.isTwoDeepViolation).toBe(true);
        });
    });

    describe('an adult who never badged out', () => {
        it('counts, and shows as here, until their visit is ended', async () => {
            await checkIn('ann');
            const fay = await checkIn('fay');
            const ben = await prisma.visit.create({ data: { personId: people.ben.id, arrivedAt: new Date(Date.now() - 20 * HOUR) } });
            invalidateAttendanceCache();

            expect(await count()).toBe(2);
            const { attendance, safety } = await getFullAttendance();
            expect(attendance.map((v) => v.participant.id)).toContain(people.ben.id);
            expect(safety.isTwoDeepViolation).toBe(false);

            const today = await orgToday();
            expect((await processCheckout(people.fay, fay.id, today)).kind).toBe('checkout');
            expect((await processCheckout(people.ben, ben.id, today)).kind).toBe('checkout');
            expect(await count()).toBe(1);
        });
    });

    describe('a shortfall', () => {
        it('shows on the scan, the kiosk and the attendance page, and emails nobody', async () => {
            await checkIn('ann');
            jest.mocked(sendEmail).mockClear();
            const queued = await prisma.emailOutbox.count();

            const body = await (await wire(processCheckin(people.fay, await orgToday()))).json();
            expect(body.warning).toMatch(/fewer than 2 supervising adults/i);
            invalidateAttendanceCache();
            expect((await getFullAttendance({ kiosk: true })).safety.isTwoDeepViolation).toBe(true);
            expect((await getFullAttendance()).safety.isTwoDeepViolation).toBe(true);

            expect(sendEmail).not.toHaveBeenCalled();
            expect(await prisma.emailOutbox.count()).toBe(queued);
        });
    });

    describe('the departure interrupt ladder', () => {
        it('warns without a confirm when the third supervising adult leaves', async () => {
            await checkIn('ann');
            await checkIn('ben');
            const cal = await checkIn('cal');

            const res = await wire(processCheckout(people.cal, cal.id, await orgToday()));
            const body = await res.json();

            expect(res.status).toBe(200);
            expect(body.warning).toMatch(/only 2 supervising adults remain/i);
            expect(await prisma.visit.findUnique({ where: { id: cal.id } })).toMatchObject({ supervisionWarnedAt: null });
        });

        it('warns AND requires a second badge when the next one leaves a youth here', async () => {
            await checkIn('ann');
            await checkIn('fay');
            const ben = await checkIn('ben');

            const first = await wire(processCheckout(people.ben, ben.id, await orgToday()));
            expect(first.status).toBe(400);
            expect((await first.json()).type).toBe('warning');
            const stamped = await prisma.visit.findUnique({ where: { id: ben.id } });
            expect(stamped?.supervisionWarnedAt).not.toBeNull();
            expect(stamped?.departedAt).toBeNull();

            const second = await wire(processCheckout(people.ben, ben.id, await orgToday()));
            expect(second.status).toBe(200);
            expect((await prisma.visit.findUnique({ where: { id: ben.id } }))?.departedAt).not.toBeNull();
        });

        it('warns without a confirm when the same departure leaves no youth behind', async () => {
            await checkIn('ann');
            const ben = await checkIn('ben');

            const res = await wire(processCheckout(people.ben, ben.id, await orgToday()));

            expect(res.status).toBe(200);
            expect((await res.json()).warning).toMatch(/leaves only 1 supervising adult/i);
            const closed = await prisma.visit.findUnique({ where: { id: ben.id } });
            expect(closed?.supervisionWarnedAt).toBeNull();
            expect(closed?.departedAt).not.toBeNull();
        });

        it('stays quiet when the departing adult\'s household is still represented', async () => {
            await checkIn('ann');
            const al = await checkIn('al');
            await checkIn('ben');

            const res = await wire(processCheckout(people.al, al.id, await orgToday()));

            expect(res.status).toBe(200);
            expect((await res.json()).warning).toBeUndefined();
        });

        it('warns a youth checking in below two, and lets them in anyway', async () => {
            await checkIn('ann');

            const res = await wire(processCheckin(people.fay, await orgToday()));
            const body = await res.json();

            expect(res.status).toBe(200);
            expect(body.type).toBe('checkin');
            expect(body.warning).toMatch(/fewer than 2 supervising adults/i);
        });
    });
});
