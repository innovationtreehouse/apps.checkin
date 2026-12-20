/**
 * @jest-environment node
 */
/** The departure time the nightly run gives each abandoned visit. */
import prisma from '@/lib/prisma';
import { processVisitCheckout } from '@/lib/attendanceTransitions';
import { runPersonAgreementSweep } from '@/lib/membership/personAgreementTriggers';
import { nightlySchedule } from '@/lib/attendance/nightlySchedule';
import { GET } from '../route';

jest.mock('@/lib/prisma', () => ({ __esModule: true, default: { $transaction: jest.fn() } }));
jest.mock('@/lib/cronAuth', () => ({ withCron: (handler: () => unknown) => handler }));
jest.mock('@/lib/appSettings', () => ({ orgToday: jest.fn().mockResolvedValue(new Date('2026-01-01T00:00:00Z')) }));
jest.mock('@/lib/programs/reservationSweep', () => {
    const none = () => jest.fn().mockResolvedValue({ sent: 0, failed: 0 });
    return { sendReservationSummaries: none(), sendReservationReminders: none(), releaseExpiredReservations: none(), remindOngoingWithoutNextRun: none() };
});
jest.mock('@/lib/emailOutbox', () => ({ retryDueEmails: jest.fn().mockResolvedValue(0), sweepEmailOutbox: jest.fn().mockResolvedValue({ unconfirmed: 0, retried: 0, sent: 0, failed: 0 }) }));
jest.mock('@/lib/attendance/nightlyClose', () => ({ duringNightlyRun: (run: () => unknown) => run() }));
jest.mock('@/lib/attendance/close', () => ({ executePendingCloses: jest.fn(), logCloseDepartures: jest.fn() }));
jest.mock('@/lib/attendance/nightlySchedule', () => ({
    ...jest.requireActual('@/lib/attendance/nightlySchedule'),
    nightlySchedule: jest.fn(),
}));
jest.mock('@/lib/attendanceTransitions', () => ({ processVisitCheckout: jest.fn().mockResolvedValue([]) }));
jest.mock('@/lib/specTrace', () => ({ traceOnCommit: (run: () => unknown) => run() }));
jest.mock('@/lib/postEventEmails', () => ({ processPostEventEmails: jest.fn().mockResolvedValue({ processedEvents: 0, emailsSent: 0, failed: 0 }) }));
jest.mock('@/lib/membership/personAgreementTriggers', () => ({ runPersonAgreementSweep: jest.fn() }));
jest.mock('@/lib/problems', () => ({ sendProblemsDigest: jest.fn() }));
jest.mock('@/lib/attendance/boardMonthlyReport', () => ({ sendBoardMonthlyReport: jest.fn().mockResolvedValue(null) }));
jest.mock('@/lib/membership/agreementFileCheck', () => ({ checkAgreementFiles: jest.fn().mockResolvedValue({ checked: 0, failures: 0 }) }));
jest.mock('@/lib/membership/signingExpiry', () => ({ unsignedRequestLines: jest.fn().mockResolvedValue([]) }));
jest.mock('@/lib/facilityLock', () => ({ lockFacility: jest.fn() }));
jest.mock('@/lib/getFullAttendance', () => ({ invalidateAttendanceCache: jest.fn() }));

const CHICAGO_2250 = { hour: 22, minute: 50, timeZone: 'America/Chicago' };
// 2026-12-13 22:50 CST, the night's scheduled close.
const ON_TIME = new Date('2026-12-14T04:50:00Z');

async function departureFor(arrivedAt: string, runAt: Date): Promise<string> {
    const tx = {
        facilityClose: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({ id: 1 }) },
        visit: {
            findMany: jest.fn().mockResolvedValue([
                { id: 7, personId: 3, arrivedAt: new Date(arrivedAt), departedAt: null, departedVia: null, person: { email: 'm@example.com', isKeyholder: false } },
            ]),
        },
        $executeRaw: jest.fn(),
        $queryRaw: jest.fn().mockResolvedValue([]),
        auditLog: { createMany: jest.fn() },
    };
    jest.mocked(prisma.$transaction).mockImplementation(((fn: (t: typeof tx) => unknown) => fn(tx)) as never);
    jest.mocked(processVisitCheckout).mockClear();
    jest.useFakeTimers({ now: runAt, doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'queueMicrotask'] });
    try {
        await GET(new Request('http://localhost/api/cron/nightly'));
    } finally {
        jest.useRealTimers();
    }
    const [visitId, departAt, , source, closeId] = jest.mocked(processVisitCheckout).mock.calls[0];
    expect([visitId, source, closeId]).toEqual([7, 'AUTO_CLOSE', 1]);
    return departAt.toISOString();
}

describe('nightly close departure time', () => {
    beforeEach(() => {
        jest.mocked(runPersonAgreementSweep).mockResolvedValue({ opened: 0, failed: 0, closedAtYearEnd: 0, closeFailed: 0, yearStart: '' });
    });

    describe('with a nightly schedule', () => {
        beforeEach(() => jest.mocked(nightlySchedule).mockReturnValue(CHICAGO_2250));

        it('departs a visit from the day before last at that day\'s close after a missed night', async () => {
            // Arrived 2026-12-11 10:00 CST; that evening's 22:50 CST is 04:50Z on the 12th.
            expect(await departureFor('2026-12-11T16:00:00Z', ON_TIME)).toBe('2026-12-12T04:50:00.000Z');
        });

        it('departs at the run time on an on-time run', async () => {
            expect(await departureFor('2026-12-13T16:00:00Z', ON_TIME)).toBe(ON_TIME.toISOString());
        });

        it('departs at the run time a visit that began after the scheduled close and before a late run', async () => {
            const late = new Date('2026-12-14T05:30:00Z');
            expect(await departureFor('2026-12-14T05:00:00Z', late)).toBe(late.toISOString());
        });
    });

    it('departs at the run time with no schedule', async () => {
        jest.mocked(nightlySchedule).mockReturnValue(null);
        expect(await departureFor('2026-12-11T16:00:00Z', ON_TIME)).toBe(ON_TIME.toISOString());
    });
});
