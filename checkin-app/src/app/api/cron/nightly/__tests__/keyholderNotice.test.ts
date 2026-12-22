/**
 * @jest-environment node
 */
/** Which abandoned keyholders the nightly force-close notice names, and that the Problems email names none. */
import type { Prisma } from '@/generated/prisma/client';
import prisma from '@/lib/prisma';
import { sendProblemsDigest } from '@/lib/problems';
import { GET } from '../route';

jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: { $transaction: jest.fn(), person: { findMany: jest.fn() }, auditLog: { create: jest.fn() }, systemMetricLog: { deleteMany: jest.fn() }, integrationErrorLog: { deleteMany: jest.fn() } },
}));
jest.mock('@/lib/cronAuth', () => ({ withCron: (handler: () => unknown) => handler }));
jest.mock('@/lib/appSettings', () => ({ orgToday: jest.fn().mockResolvedValue(new Date('2026-01-01T00:00:00Z')) }));
jest.mock('@/lib/programs/reservationSweep', () => {
    const none = () => jest.fn().mockResolvedValue({ sent: 0, failed: 0 });
    return { sendReservationSummaries: none(), sendReservationReminders: none(), releaseExpiredReservations: none(), remindOngoingWithoutNextRun: none() };
});
jest.mock('@/lib/emailOutbox', () => ({ retryDueEmails: jest.fn().mockResolvedValue(0), sweepEmailOutbox: jest.fn().mockResolvedValue({ unconfirmed: 0, retried: 0, sent: 0, failed: 0 }) }));
jest.mock('@/lib/attendance/nightlyClose', () => ({ duringNightlyRun: (run: () => unknown) => run() }));
jest.mock('@/lib/attendance/close', () => ({ executePendingCloses: jest.fn(), logCloseDepartures: jest.fn() }));
jest.mock('@/lib/attendanceTransitions', () => ({
    processVisitCheckout: jest.fn().mockResolvedValue([{ departedAt: new Date(), departedVia: 'NIGHTLY_SWEEP' }]),
}));
jest.mock('@/lib/specTrace', () => ({ traceOnCommit: (run: () => unknown) => run() }));
jest.mock('@/lib/postEventEmails', () => ({ processPostEventEmails: jest.fn().mockResolvedValue({ processedEvents: 0, emailsSent: 0, failed: 0 }) }));
jest.mock('@/lib/membership/personAgreementTriggers', () => ({
    runPersonAgreementSweep: jest.fn().mockResolvedValue({ opened: 0, failed: 0, yearStart: '' }),
}));
jest.mock('@/lib/problems', () => ({ sendProblemsDigest: jest.fn() }));
jest.mock('@/lib/attendance/boardMonthlyReport', () => ({ sendBoardMonthlyReport: jest.fn().mockResolvedValue(null) }));
jest.mock('@/lib/membership/agreementFileCheck', () => ({ checkAgreementFiles: jest.fn().mockResolvedValue({ checked: 0, failures: 0 }) }));
jest.mock('@/lib/membership/signingExpiry', () => ({ unsignedRequestLines: jest.fn().mockResolvedValue([]) }));
jest.mock('@/lib/facilityLock', () => ({ lockFacility: jest.fn() }));
jest.mock('@/lib/getFullAttendance', () => ({ invalidateAttendanceCache: jest.fn() }));

const HOUSEHOLD_STATUS: Record<number, string> = { 1: 'ACTIVE', 2: 'REVOKED', 3: 'DENIED' };
const NAME: Record<number, string> = { 1: 'Active Keyholder', 2: 'Revoked Keyholder', 3: 'Denied Keyholder' };

/** Applies the id list and the household-status exclusion the keyholder query carries. */
function personFindMany(args: { where: Prisma.PersonWhereInput }) {
    const ids = (args.where.id as { in: number[] }).in;
    const voided = (args.where.NOT as { household: { orgMembership: { status: { in: string[] } } } })
        .household.orgMembership.status.in;
    const people = ids.filter(id => args.where.isKeyholder === true && !voided.includes(HOUSEHOLD_STATUS[id]));
    return Promise.resolve(people.map(id => ({ id })));
}

function makeTx() {
    return {
        facilityClose: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn(({ data }: { data: { closedAt: Date } }) => Promise.resolve({ id: 1, closedAt: data.closedAt })) },
        visit: {
            findMany: jest.fn().mockResolvedValue([1, 2, 3].map(id => ({
                id: 10 + id, personId: id, departedAt: null, departedVia: null,
                person: { id, name: NAME[id], email: `k${id}@example.com`, isKeyholder: true },
            }))),
        },
        $executeRaw: jest.fn(),
        $queryRaw: jest.fn().mockResolvedValue([]),
        auditLog: { createMany: jest.fn() },
    };
}

function run(tx = makeTx()) {
    jest.mocked(prisma.$transaction).mockImplementation(((fn: (t: ReturnType<typeof makeTx>) => unknown) => fn(tx)) as never);
    jest.mocked(prisma.person.findMany).mockImplementation(personFindMany as never);
    return GET(new Request('http://localhost/api/cron/nightly'));
}

const notice = () => JSON.stringify(jest.mocked(prisma.auditLog.create).mock.calls[0][0].data.newData);
const tonight = () => jest.mocked(sendProblemsDigest).mock.calls.at(-1)?.[1];

beforeEach(() => jest.clearAllMocks());

it('names an ACTIVE household keyholder and not a REVOKED or DENIED one', async () => {
    await run();

    expect(/Abandoned keyholders: ([^.]*)\./.exec(notice())?.[1]).toBe('Active Keyholder');
});

it('records the live abandoned keyholder for the monthly report, and leaves it out of the Problems email', async () => {
    const res = await run();

    expect(tonight()).toEqual([]);
    expect(prisma.auditLog.create).toHaveBeenCalledTimes(1);
    expect(jest.mocked(prisma.auditLog.create).mock.calls[0][0].data.newData).toMatchObject({ keyholderVisitIds: [11] });
    expect(jest.mocked(prisma.auditLog.create).mock.calls[0][0].data.tableName).toBe('SYSTEM_NOTIFY');
    expect((await res.json()).facilityClose).toEqual({ checkedOutCount: 3, abandonedKeyholders: 1 });
});

it('lists no force-closed non-keyholder in the Problems email, and still writes the audit row', async () => {
    const tx = makeTx();
    tx.visit.findMany.mockResolvedValue([{
        id: 20, personId: 5, departedAt: null, departedVia: null,
        person: { id: 5, name: 'Normal Member', email: 'm@example.com', isKeyholder: false },
    }]);

    await run(tx);

    expect(tonight()).toEqual([]);
    expect(notice()).toContain('Normal Member');
    expect(notice()).not.toContain('Abandoned keyholders');
});
