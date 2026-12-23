/**
 * @jest-environment node
 */
/** What the nightly run reports when a checkout or an agreement open fails. */
import prisma from '@/lib/prisma';
import { processVisitCheckout } from '@/lib/attendanceTransitions';
import { runPersonAgreementSweep } from '@/lib/membership/personAgreementTriggers';
import { sendProblemsDigest } from '@/lib/problems';
import { sendBoardMonthlyReport } from '@/lib/attendance/boardMonthlyReport';
import { checkAgreementFiles } from '@/lib/membership/agreementFileCheck';
import { unsignedRequestLines } from '@/lib/membership/signingExpiry';
import { processPostEventEmails } from '@/lib/postEventEmails';
import { inRun, newRun } from '@/lib/finishRun';
import { retryDueEmails, sweepEmailOutbox } from '@/lib/emailOutbox';
import {
    releaseExpiredReservations,
    remindOngoingWithoutNextRun,
    sendReservationReminders,
    sendReservationSummaries,
} from '@/lib/programs/reservationSweep';
import { GET } from '../route';

jest.mock('@/lib/prisma', () => ({ __esModule: true, default: { $transaction: jest.fn(), systemMetricLog: { deleteMany: jest.fn() }, integrationErrorLog: { deleteMany: jest.fn() } } }));

jest.mock('@/lib/cronAuth', () => ({ withCron: (handler: () => unknown) => handler }));
jest.mock('@/lib/appSettings', () => ({ orgToday: jest.fn().mockResolvedValue(new Date('2026-01-01T00:00:00Z')) }));
jest.mock('@/lib/programs/reservationSweep', () => {
    const none = () => jest.fn().mockResolvedValue({ sent: 0, failed: 0 });
    return { sendReservationSummaries: none(), sendReservationReminders: none(), releaseExpiredReservations: none(), remindOngoingWithoutNextRun: none() };
});
jest.mock('@/lib/emailOutbox', () => ({ retryDueEmails: jest.fn().mockResolvedValue(0), sweepEmailOutbox: jest.fn().mockResolvedValue({ unconfirmed: 0, retried: 0, sent: 0, failed: 0 }) }));
jest.mock('@/lib/attendance/nightlyClose', () => ({ duringNightlyRun: (run: () => unknown) => run() }));
jest.mock('@/lib/attendance/close', () => ({ executePendingCloses: jest.fn(), logCloseDepartures: jest.fn() }));
jest.mock('@/lib/attendanceTransitions', () => ({ processVisitCheckout: jest.fn() }));
jest.mock('@/lib/specTrace', () => ({ traceOnCommit: (run: () => unknown) => run() }));
jest.mock('@/lib/postEventEmails', () => ({ processPostEventEmails: jest.fn().mockResolvedValue({ processedEvents: 0, emailsSent: 0, failed: 0 }) }));
jest.mock('@/lib/membership/personAgreementTriggers', () => ({ runPersonAgreementSweep: jest.fn() }));
jest.mock('@/lib/problems', () => ({ sendProblemsDigest: jest.fn() }));
jest.mock('@/lib/attendance/boardMonthlyReport', () => ({ sendBoardMonthlyReport: jest.fn().mockResolvedValue(null) }));
jest.mock('@/lib/membership/agreementFileCheck', () => ({ checkAgreementFiles: jest.fn().mockResolvedValue({ checked: 0, failures: 0 }) }));
jest.mock('@/lib/membership/signingExpiry', () => ({ unsignedRequestLines: jest.fn().mockResolvedValue([]) }));
jest.mock('@/lib/facilityLock', () => ({ lockFacility: jest.fn() }));
jest.mock('@/lib/getFullAttendance', () => ({ invalidateAttendanceCache: jest.fn() }));

const EMAIL = 'member@example.com';

function makeTx() {
    return {
        facilityClose: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn(({ data }: { data: { closedAt: Date } }) => Promise.resolve({ id: 1, closedAt: data.closedAt })) },
        visit: {
            findMany: jest.fn().mockResolvedValue([
                { id: 7, personId: 3, departedAt: null, departedVia: null, person: { email: EMAIL, isKeyholder: false } },
            ]),
        },
        $executeRaw: jest.fn(),
        $queryRaw: jest.fn().mockResolvedValue([]),
        auditLog: { createMany: jest.fn() },
    };
}

describe('nightly cron failures', () => {
    it('logs a failed checkout by person id, not email, and counts agreement failures', async () => {
        jest.mocked(prisma.$transaction).mockImplementation(((fn: (t: ReturnType<typeof makeTx>) => unknown) => fn(makeTx())) as never);
        jest.mocked(processVisitCheckout).mockRejectedValue(new Error('lock timeout'));
        jest.mocked(runPersonAgreementSweep).mockResolvedValue({ opened: 0, failed: 2, closedAtYearEnd: 0, closeFailed: 0, yearStart: '' });
        const errors = jest.spyOn(console, 'error').mockImplementation(() => {});

        const res = await GET(new Request('http://localhost/api/cron/nightly'));

        const logged = errors.mock.calls.map(([message]) => String(message));
        expect(logged).toEqual([expect.stringContaining('(person 3)')]);
        expect(logged.join('\n')).not.toContain(EMAIL);
        expect((await res.json()).failed).toBe(3);
    });

    it('closes the other visits when one checkout throws, records the failure on the run, and emails it tonight', async () => {
        const tx = makeTx();
        tx.visit.findMany.mockResolvedValue([
            { id: 7, personId: 3, departedAt: null, departedVia: null, person: { email: EMAIL, isKeyholder: false } },
            { id: 8, personId: 4, departedAt: null, departedVia: null, person: { email: 'b@example.com', isKeyholder: false } },
        ]);
        jest.mocked(prisma.$transaction).mockImplementation(((fn: (t: ReturnType<typeof makeTx>) => unknown) => fn(tx)) as never);
        jest.mocked(processVisitCheckout).mockReset()
            .mockRejectedValueOnce(new Error('lock timeout'))
            .mockResolvedValueOnce([]);
        jest.mocked(runPersonAgreementSweep).mockResolvedValue({ opened: 0, failed: 0, closedAtYearEnd: 0, closeFailed: 0, yearStart: '' });
        jest.spyOn(console, 'error').mockImplementation(() => {});
        const run = newRun();

        const res = await inRun(run, () => GET(new Request('http://localhost/api/cron/nightly')));

        expect(jest.mocked(processVisitCheckout).mock.calls.map(([visitId]) => visitId)).toEqual([7, 8]);
        expect((await res.json()).failed).toBe(1);
        expect(run.reports).toEqual([{ lane: 'attendance nightly-close', kind: 'bug', detail: 'visit 7, person 3' }]);
        expect(jest.mocked(sendProblemsDigest).mock.calls.at(-1)?.[1]).toEqual([{ text: expect.stringContaining('visit 7, person 3') }]);
        const [sentAt, , runStartedAt] = jest.mocked(sendProblemsDigest).mock.calls.at(-1) ?? [];
        expect(runStartedAt).toBeInstanceOf(Date);
        expect(Number(runStartedAt) <= Number(sentAt)).toBe(true);
    });

    it('counts an agreement file check that cannot run as a failure, and still sends the digest', async () => {
        jest.mocked(prisma.$transaction).mockImplementation(((fn: (t: ReturnType<typeof makeTx>) => unknown) => fn({ ...makeTx(), visit: { findMany: jest.fn().mockResolvedValue([]) } })) as never);
        jest.mocked(runPersonAgreementSweep).mockResolvedValue({ opened: 0, failed: 0, closedAtYearEnd: 0, closeFailed: 0, yearStart: '' });
        jest.mocked(checkAgreementFiles).mockRejectedValueOnce(new Error('bucket unreachable'));
        jest.mocked(sendProblemsDigest).mockClear();
        jest.spyOn(console, 'error').mockImplementation(() => {});

        const res = await GET(new Request('http://localhost/api/cron/nightly'));

        expect(await res.json()).toMatchObject({ failed: 1, agreementFiles: null });
        expect(sendProblemsDigest).toHaveBeenCalledTimes(1);
    });

    it('fails the run when the unsigned agreement request check throws, and says so in tonight\'s email', async () => {
        jest.mocked(prisma.$transaction).mockImplementation(((fn: (t: ReturnType<typeof makeTx>) => unknown) => fn({ ...makeTx(), visit: { findMany: jest.fn().mockResolvedValue([]) } })) as never);
        jest.mocked(runPersonAgreementSweep).mockResolvedValue({ opened: 0, failed: 0, closedAtYearEnd: 0, closeFailed: 0, yearStart: '' });
        jest.mocked(unsignedRequestLines).mockRejectedValueOnce(new Error('database unreachable'));
        jest.mocked(sendProblemsDigest).mockClear();

        await expect(GET(new Request('http://localhost/api/cron/nightly'))).rejects.toThrow('database unreachable');

        expect(jest.mocked(sendProblemsDigest).mock.calls.at(-1)?.[1]).toEqual([{ text: expect.stringContaining('could not list agreement requests') }]);
    });

    it("sends tonight's automatic email retries before the Problems email, so a failed retry is on it", async () => {
        jest.mocked(prisma.$transaction).mockImplementation(((fn: (t: ReturnType<typeof makeTx>) => unknown) => fn({ ...makeTx(), visit: { findMany: jest.fn().mockResolvedValue([]) } })) as never);
        jest.mocked(runPersonAgreementSweep).mockResolvedValue({ opened: 0, failed: 0, closedAtYearEnd: 0, closeFailed: 0, yearStart: '' });
        const order: string[] = [];
        jest.mocked(retryDueEmails).mockImplementationOnce(async () => { order.push('retry'); return 0; });
        jest.mocked(sendProblemsDigest).mockImplementationOnce(async () => { order.push('digest'); });

        await GET(new Request('http://localhost/api/cron/nightly'));

        expect(order).toEqual(['retry', 'digest']);
    });

    it("counts an email outbox sweep and a Board report that throw, and still runs the steps after them", async () => {
        jest.mocked(prisma.$transaction).mockImplementation(((fn: (t: ReturnType<typeof makeTx>) => unknown) => fn({ ...makeTx(), visit: { findMany: jest.fn().mockResolvedValue([]) } })) as never);
        jest.mocked(runPersonAgreementSweep).mockResolvedValue({ opened: 0, failed: 0, closedAtYearEnd: 0, closeFailed: 0, yearStart: '' });
        jest.mocked(sweepEmailOutbox).mockRejectedValueOnce(new Error('outbox unreadable'));
        jest.mocked(sendBoardMonthlyReport).mockRejectedValueOnce(new Error('report failed'));
        jest.mocked(checkAgreementFiles).mockClear();
        jest.mocked(sendProblemsDigest).mockClear();
        jest.spyOn(console, 'error').mockImplementation(() => {});

        const res = await GET(new Request('http://localhost/api/cron/nightly'));

        expect(await res.json()).toMatchObject({ success: true, failed: 2, emailOutbox: null, boardMonthlyReport: null });
        expect(checkAgreementFiles).toHaveBeenCalledTimes(1);
        expect(sendProblemsDigest).toHaveBeenCalledTimes(1);
    });

    it('counts a failed post-event send', async () => {
        jest.mocked(prisma.$transaction).mockImplementation(((fn: (t: ReturnType<typeof makeTx>) => unknown) => fn({ ...makeTx(), visit: { findMany: jest.fn().mockResolvedValue([]) } })) as never);
        jest.mocked(runPersonAgreementSweep).mockResolvedValue({ opened: 0, failed: 0, closedAtYearEnd: 0, closeFailed: 0, yearStart: '' });
        jest.mocked(processPostEventEmails).mockResolvedValueOnce({ processedEvents: 1, emailsSent: 2, failed: 1 });

        const res = await GET(new Request('http://localhost/api/cron/nightly'));

        expect(await res.json()).toMatchObject({ failed: 1, postEvents: { failed: 1 } });
    });

    it('sends the reservation summary before the release, and a step that throws leaves the rest to run', async () => {
        jest.mocked(prisma.$transaction).mockImplementation(((fn: (t: ReturnType<typeof makeTx>) => unknown) => fn({ ...makeTx(), visit: { findMany: jest.fn().mockResolvedValue([]) } })) as never);
        jest.mocked(runPersonAgreementSweep).mockResolvedValue({ opened: 0, failed: 0, closedAtYearEnd: 0, closeFailed: 0, yearStart: '' });
        jest.mocked(sendReservationReminders).mockRejectedValueOnce(new Error('reminders failed'));
        jest.mocked(releaseExpiredReservations).mockResolvedValueOnce({ sent: 2, failed: 1, released: 3 });
        jest.spyOn(console, 'error').mockImplementation(() => {});

        const res = await GET(new Request('http://localhost/api/cron/nightly'));

        const order = (fn: jest.Mock) => fn.mock.invocationCallOrder.at(-1) ?? 0;
        expect(order(jest.mocked(sendReservationSummaries))).toBeLessThan(order(jest.mocked(releaseExpiredReservations)));
        expect(remindOngoingWithoutNextRun).toHaveBeenCalled();
        expect(await res.json()).toMatchObject({ failed: 2, reservations: { failed: 2, released: { released: 3 } } });
    });

    it('adds reminders that could not be written to the count of failures the run reports', async () => {
        jest.mocked(prisma.$transaction).mockImplementation(((fn: (t: ReturnType<typeof makeTx>) => unknown) => fn({ ...makeTx(), visit: { findMany: jest.fn().mockResolvedValue([]) } })) as never);
        jest.mocked(runPersonAgreementSweep).mockResolvedValue({ opened: 0, failed: 0, closedAtYearEnd: 0, closeFailed: 0, yearStart: '' });
        jest.mocked(sendReservationReminders).mockResolvedValueOnce({ sent: 0, failed: 1 });
        jest.mocked(remindOngoingWithoutNextRun).mockResolvedValueOnce({ sent: 0, failed: 1 });

        const res = await GET(new Request('http://localhost/api/cron/nightly'));

        expect(await res.json()).toMatchObject({ failed: 2, reservations: { reminders: { failed: 1 }, ongoingReminders: { failed: 1 } } });
    });

    it('deletes only system metrics over 30 days old', async () => {
        jest.mocked(prisma.$transaction).mockImplementation(((fn: (t: ReturnType<typeof makeTx>) => unknown) => fn({ ...makeTx(), visit: { findMany: jest.fn().mockResolvedValue([]) } })) as never);
        jest.mocked(runPersonAgreementSweep).mockResolvedValue({ opened: 0, failed: 0, closedAtYearEnd: 0, closeFailed: 0, yearStart: '' });
        jest.mocked(prisma.systemMetricLog.deleteMany).mockClear();
        const before = Date.now();

        await GET(new Request('http://localhost/api/cron/nightly'));

        const calls = jest.mocked(prisma.systemMetricLog.deleteMany).mock.calls;
        expect(calls).toEqual([[{ where: { timestamp: { lt: expect.any(Date) } } }]]);
        const { lt } = calls[0][0]?.where?.timestamp as { lt: Date };
        const thirtyDays = 30 * 24 * 60 * 60 * 1000;
        expect(lt.getTime()).toBeGreaterThanOrEqual(before - thirtyDays);
        expect(lt.getTime()).toBeLessThanOrEqual(Date.now() - thirtyDays);
    });

    it('deletes the Link Status errors past their retention', async () => {
        jest.mocked(prisma.$transaction).mockImplementation(((fn: (t: ReturnType<typeof makeTx>) => unknown) => fn({ ...makeTx(), visit: { findMany: jest.fn().mockResolvedValue([]) } })) as never);
        jest.mocked(runPersonAgreementSweep).mockResolvedValue({ opened: 0, failed: 0, closedAtYearEnd: 0, closeFailed: 0, yearStart: '' });
        jest.mocked(prisma.integrationErrorLog.deleteMany).mockClear();

        await GET(new Request('http://localhost/api/cron/nightly'));

        expect(prisma.integrationErrorLog.deleteMany).toHaveBeenCalledWith({
            where: { timestamp: { lt: expect.any(Date) }, NOT: { source: { in: ['email', 'post-event-email'] }, resolvedAt: null } },
        });
    });

    it('counts each failed delete of old rows, with every other step run', async () => {
        jest.mocked(prisma.$transaction).mockImplementation(((fn: (t: ReturnType<typeof makeTx>) => unknown) => fn({ ...makeTx(), visit: { findMany: jest.fn().mockResolvedValue([]) } })) as never);
        jest.mocked(runPersonAgreementSweep).mockResolvedValue({ opened: 0, failed: 0, closedAtYearEnd: 0, closeFailed: 0, yearStart: '' });
        jest.mocked(prisma.systemMetricLog.deleteMany).mockRejectedValueOnce(new Error('statement timeout'));
        jest.mocked(prisma.integrationErrorLog.deleteMany).mockRejectedValueOnce(new Error('statement timeout'));
        jest.mocked(sendBoardMonthlyReport).mockClear();
        jest.mocked(sendProblemsDigest).mockClear();
        jest.spyOn(console, 'error').mockImplementation(() => {});

        const res = await GET(new Request('http://localhost/api/cron/nightly'));

        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ success: true, failed: 2 });
        expect(sendBoardMonthlyReport).toHaveBeenCalledTimes(1);
        expect(sendProblemsDigest).toHaveBeenCalledTimes(1);
    });
});
