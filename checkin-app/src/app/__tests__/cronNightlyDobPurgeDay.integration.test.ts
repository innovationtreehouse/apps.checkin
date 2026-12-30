/**
 * @jest-environment node
 */
/**
 * The nightly date-of-birth purge judges age on the organization's day. The run
 * is on an evening when UTC is already on the next day, over a database session
 * in a zone behind UTC, where a day sent as a moment would shift.
 */
import { GET } from '@/app/api/cron/nightly/route';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';

jest.mock('@/lib/email', () => ({
    runPaced: (tasks: Array<() => Promise<unknown>>) => Promise.all(tasks.map((t) => t())),
    sendEmail: jest.fn().mockResolvedValue(true),
}));
jest.mock('@/lib/membership/personAgreementTriggers', () => ({
    runPersonAgreementSweep: jest.fn().mockResolvedValue({ opened: 0, failed: 0, closedAtYearEnd: 0, closeFailed: 0 }),
}));
jest.mock('@/lib/programs/reservationSweep', () => {
    const none = () => jest.fn().mockResolvedValue({ sent: 0, failed: 0 });
    return { sendReservationSummaries: none(), sendReservationReminders: none(), releaseExpiredReservations: none(), remindOngoingWithoutNextRun: none() };
});
jest.mock('@/lib/attendance/boardMonthlyReport', () => ({ sendBoardMonthlyReport: jest.fn().mockResolvedValue(null) }));
jest.mock('@/lib/problems', () => ({ ...jest.requireActual('@/lib/problems'), sendProblemsDigest: jest.fn() }));

const TAG = 'nightly-dob-purge-day';
const ZONE = 'America/New_York';
// 22:30 on 9 June in ZONE.
const EVENING = new Date('2026-06-10T02:30:00.000Z');

describe('nightly date-of-birth purge on an evening when UTC is on the next day', () => {
    const originalPgOptions = process.env.PGOPTIONS;
    const originalCronSecret = process.env.CRON_SECRET;
    let originalZone: string | undefined;

    async function wipe() {
        const people = await prisma.person.findMany({ where: { email: { contains: TAG } }, select: { id: true, householdId: true } });
        await prisma.auditLog.deleteMany({ where: { tableName: 'Person', affectedEntityId: { in: people.map((p) => p.id) } } });
        await prisma.person.deleteMany({ where: { id: { in: people.map((p) => p.id) } } });
        await prisma.household.deleteMany({ where: { id: { in: people.map((p) => p.householdId) } } });
    }

    beforeAll(async () => {
        // Read when a connection opens, so it is set before the first query.
        process.env.PGOPTIONS = '-c timezone=America/Los_Angeles';
        process.env.CRON_SECRET = 'test-secret';
        await wipe();
        originalZone = (await prisma.appSettings.findUnique({ where: { id: 1 } }))?.timezone;
        await prisma.appSettings.upsert({ where: { id: 1 }, create: { id: 1, timezone: ZONE }, update: { timezone: ZONE } });
    });

    afterAll(async () => {
        jest.useRealTimers();
        await wipe();
        if (originalZone) await prisma.appSettings.update({ where: { id: 1 }, data: { timezone: originalZone } });
        else await prisma.appSettings.delete({ where: { id: 1 } });
        await prisma.$disconnect();
        if (originalPgOptions === undefined) delete process.env.PGOPTIONS;
        else process.env.PGOPTIONS = originalPgOptions;
        if (originalCronSecret === undefined) delete process.env.CRON_SECRET;
        else process.env.CRON_SECRET = originalCronSecret;
    });

    it('keeps the date of a person who turns 26 tomorrow and deletes that of one who turns 26 today', async () => {
        const born = (name: string, day: string) => fixtureClient.person.create({
            data: {
                name, email: `${name.toLowerCase()}-${TAG}@example.com`, dateOfBirth: new Date(day),
                isHouseholdLead: true, household: { create: { name: `HH ${TAG}` } },
            },
        });
        const tomorrow = await born('Tomorrow', '2000-06-10');
        const today = await born('Today', '2000-06-09');
        const [{ zone }] = await prisma.$queryRaw<{ zone: string }[]>`SELECT current_setting('TimeZone') AS zone`;
        expect(zone).toBe('America/Los_Angeles');

        // Date faked only (timers real) so Prisma's pg pool keeps working.
        jest.useFakeTimers({
            now: EVENING,
            doNotFake: [
                'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
                'setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask', 'hrtime', 'performance',
            ],
        });
        const res = await GET(new Request('http://localhost:4000/api/cron/nightly', {
            headers: { authorization: 'Bearer test-secret' },
        }));
        jest.useRealTimers();
        expect(res.status).toBe(200);

        const read = (id: number) => prisma.person.findUniqueOrThrow({
            where: { id }, select: { dateOfBirth: true, isDeclaredAdult: true },
        });
        expect(await read(tomorrow.id)).toEqual({ dateOfBirth: new Date('2000-06-10'), isDeclaredAdult: false });
        expect(await read(today.id)).toEqual({ dateOfBirth: null, isDeclaredAdult: true });
    });
});
