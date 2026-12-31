/**
 * @jest-environment node
 */
/**
 * Queued kiosk scans that show the room short of two-deep, against the real DB:
 * each is applied as scanned, recorded once at its own time, and listed in the
 * Board's monthly report.
 */
import { POST } from '@/app/api/scan/route';
import prisma from '@/lib/prisma';
import { authenticateRequest } from '@/lib/auth';
import { monthLines } from '@/lib/attendance/boardMonthlyReport';
import { SHORT_ARRIVAL_TABLE, SHORT_DEPARTURE_TABLE } from '@/lib/attendance/scan';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { SCAN_PROTOCOL_VERSION } from '@/lib/scanProtocol';
import { formatDateTime } from '@/lib/time';
import { snapshotBoardSettings } from '@/test-helpers/boardSettings';
import { householdWithLead } from '@/test-helpers/householdLead';
import { deleteMembershipsWithDependents } from '@/test-helpers/membershipCleanup';

jest.mock('@/lib/auth', () => ({ authenticateRequest: jest.fn() }));
jest.mock('@/lib/notifications', () => ({
    sendCheckinNotifications: jest.fn().mockResolvedValue(undefined),
    sendNotification: jest.fn().mockResolvedValue(undefined),
}));

const TAG = 'two-deep-short-records';
const TZ = 'America/Chicago';
const TABLES = [SHORT_ARRIVAL_TABLE, SHORT_DEPARTURE_TABLE];

const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);

describe('queued scans that show the room short of two-deep (real DB)', () => {
    const householdIds: number[] = [];
    let first: number, second: number, youth: number, parent: number, uncleared: number, otherYouth: number;
    let everyone: number[];
    let restoreBoardSettings: () => Promise<void>;

    beforeAll(async () => {
        (authenticateRequest as jest.Mock).mockResolvedValue({ type: 'kiosk' });
        restoreBoardSettings = await snapshotBoardSettings();
        const policy = { bgRecheckMonths: 120, orgMembershipYearBoundary: new Date('2000-08-01') };
        await prisma.boardSettings.upsert({ where: { id: 1 }, create: { id: 1, ...policy }, update: policy });

        const clearedAdult = async (name: string) => {
            const adult = await fixtureClient.person.create({
                data: {
                    name: `${name} ${TAG}`, email: `${name}-${TAG}@example.com`, isDeclaredAdult: true, lastBackgroundCheck: new Date('2026-06-01'), isHouseholdLead: true,
                    household: { create: { name: `${name} ${TAG}`, orgMembership: { create: { memberSince: new Date('2026-01-01'), status: 'ACTIVE' } } } },
                },
            });
            householdIds.push(adult.householdId);
            return adult.id;
        };
        first = await clearedAdult('first');
        second = await clearedAdult('second');

        const householdId = await householdWithLead(fixtureClient, { name: `youth ${TAG}` });
        householdIds.push(householdId);
        parent = (await prisma.person.findFirstOrThrow({ where: { householdId }, select: { id: true } })).id;
        youth = (await fixtureClient.person.create({
            data: { name: `youth ${TAG}`, email: `youth-${TAG}@example.com`, dateOfBirth: new Date('2015-01-01'), householdId },
        })).id;
        const unrelatedHouseholdId = await householdWithLead(fixtureClient, { name: `uncleared ${TAG}` });
        householdIds.push(unrelatedHouseholdId);
        uncleared = (await prisma.person.findFirstOrThrow({ where: { householdId: unrelatedHouseholdId }, select: { id: true } })).id;
        otherYouth = (await fixtureClient.person.create({
            data: { name: `other youth ${TAG}`, email: `other-youth-${TAG}@example.com`, dateOfBirth: new Date('2015-01-01'), householdId: unrelatedHouseholdId },
        })).id;
        everyone = [first, second, youth, parent, uncleared, otherYouth];
    });

    // A close fences a replayed IN scanned before it, so other suites' recent closes move out of the way.
    beforeEach(async () => {
        await prisma.facilityClose.updateMany({ where: { closedAt: { gt: minutesAgo(2 * 24 * 60) } }, data: { closedAt: new Date(0) } });
    });

    afterEach(async () => {
        const personId = { in: everyone };
        await prisma.auditLog.deleteMany({ where: { tableName: { in: TABLES }, secondaryAffectedEntity: personId } });
        await prisma.presenceEvent.deleteMany({ where: { personId } });
        await prisma.visit.deleteMany({ where: { personId } });
        await prisma.rawBadgeLog.deleteMany({ where: { personId } });
    });

    afterAll(async () => {
        const householdId = { in: householdIds };
        await deleteMembershipsWithDependents(fixtureClient, { householdId });
        await prisma.person.deleteMany({ where: { householdId } });
        await prisma.household.deleteMany({ where: { id: householdId } });
        await restoreBoardSettings();
    });

    const inside = (personIds: number[], arrivedAt: Date, departed: { departedAt: Date; departedVia: 'AUTO_CLOSE' } | null = null) =>
        prisma.visit.createMany({ data: personIds.map(personId => ({ personId, arrivedAt, arrivedVia: 'SCANNER' as const, ...departed })) });

    async function replay(participantId: number, intent: 'IN' | 'OUT', scannedAt: Date) {
        const res = await POST(new Request('http://localhost/api/scan', {
            method: 'POST',
            body: JSON.stringify({
                participantId, intent, scannedAt: scannedAt.toISOString(), replay: true, protocolVersion: SCAN_PROTOCOL_VERSION,
                clientEventId: `${TAG}-${participantId}-${intent}-${scannedAt.getTime()}`,
            }),
        }) as unknown as import('next/server').NextRequest);
        expect(res.status).toBe(200);
        return res.json();
    }

    const records = () => prisma.auditLog.findMany({
        where: { tableName: { in: TABLES }, secondaryAffectedEntity: { in: everyone } },
        orderBy: { id: 'asc' },
        select: { tableName: true, secondaryAffectedEntity: true, newData: true },
    });
    const departureRow = (personId: number, departedAt: Date) => (
        { tableName: SHORT_DEPARTURE_TABLE, secondaryAffectedEntity: personId, newData: { replayed: true, departedAt: departedAt.toISOString() } });
    const reported = async (line: string) => (await monthLines(minutesAgo(5), minutesAgo(-5), TZ)).filter(l => l === line).length;
    const at = (d: Date) => formatDateTime(d, { timeZone: TZ, dateStyle: 'medium', timeStyle: 'short' });

    it('records a youth who arrived short, though a second adult is in by the time the scan is delivered', async () => {
        const arrived = minutesAgo(30);
        await inside([first], minutesAgo(60));
        await inside([second], minutesAgo(20));

        expect((await replay(youth, 'IN', arrived)).type).toBe('checkin');
        expect((await replay(youth, 'IN', arrived)).type).toBe('duplicate_ignored');

        expect(await records()).toEqual([{ tableName: SHORT_ARRIVAL_TABLE, secondaryAffectedEntity: youth, newData: { arrivedAt: arrived.toISOString() } }]);
        expect(await reported(`A youth arrived while the room was short of two-deep: ${at(arrived)}`)).toBe(1);
    });

    it.each([
        ['two supervising adults are inside', () => [first, second]],
        ["an adult of the youth's own household is inside", () => [first, parent]],
    ])('records no arrival when %s', async (_label, present) => {
        await inside(present(), minutesAgo(60));

        expect((await replay(youth, 'IN', minutesAgo(30))).type).toBe('checkin');

        expect(await records()).toEqual([]);
    });

    it('applies queued departures that leave a youth short without a warning, and records each adult leaving in turn', async () => {
        const left = minutesAgo(30);
        const leftAfter = minutesAgo(25);
        await inside([first, second, youth], minutesAgo(60));

        const answer = await replay(second, 'OUT', left);
        expect(answer.type).toBe('checkout');
        expect(answer.warning).toBeUndefined();
        expect((await replay(second, 'OUT', left)).type).toBe('duplicate_ignored');
        expect((await replay(first, 'OUT', leftAfter)).type).toBe('checkout');

        for (const [personId, departedAt] of [[second, left], [first, leftAfter]] as const) {
            expect(await prisma.visit.findFirstOrThrow({ where: { personId } })).toMatchObject({ departedAt, departedVia: 'SCANNER' });
        }
        expect(await records()).toEqual([departureRow(second, left), departureRow(first, leftAfter)]);
        expect(await reported(`Left a youth without two-deep cover: second ${TAG} checked out ${at(left)}, while the kiosk was offline`)).toBe(1);
        expect(await reported(`Left a youth without two-deep cover: first ${TAG} checked out ${at(leftAfter)}, while the kiosk was offline`)).toBe(1);
    });

    it.each([
        ['a lone supervising adult leaves an unrelated youth', () => [first, youth], () => first],
        ['an uncleared parent leaves their youth with one supervising adult', () => [first, youth, parent], () => parent],
        ["an uncleared parent leaves their youth in a room already short for another household's youth", () => [first, youth, parent, otherYouth], () => parent],
    ])('records a queued departure when %s', async (_label, present, leaver) => {
        const left = minutesAgo(30);
        await inside(present(), minutesAgo(60));

        expect((await replay(leaver(), 'OUT', left)).type).toBe('checkout');

        expect(await records()).toEqual([departureRow(leaver(), left)]);
    });

    it('records nothing when an unrelated adult who is not supervising leaves a room already short', async () => {
        await inside([first, youth, uncleared], minutesAgo(60));

        expect((await replay(uncleared, 'OUT', minutesAgo(30))).type).toBe('checkout');

        expect(await records()).toEqual([]);
    });

    it('records a queued departure delivered after the nightly run closed everyone', async () => {
        const left = minutesAgo(30);
        await inside([first, second, youth], minutesAgo(60), { departedAt: minutesAgo(10), departedVia: 'AUTO_CLOSE' });

        await replay(second, 'OUT', left);

        expect(await prisma.visit.findFirstOrThrow({ where: { personId: second } })).toMatchObject({ departedAt: left, departedVia: 'SCANNER' });
        expect(await records()).toEqual([departureRow(second, left)]);
    });

    it('records no departure that leaves the youth with their own household adult', async () => {
        await inside([first, second, youth, parent], minutesAgo(60));

        expect((await replay(second, 'OUT', minutesAgo(30))).type).toBe('checkout');

        expect(await records()).toEqual([]);
    });
});
