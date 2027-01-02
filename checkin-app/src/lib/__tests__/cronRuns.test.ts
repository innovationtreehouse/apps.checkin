/**
 * @jest-environment node
 */
/**
 * Health derivation for the cron run ledger. The DB half is two stubbed reads; what
 * is worth testing is the rule applied to their rows — each job judged late against
 * its own CRON_SCHEDULES entry, no verdict at all without one — and above all that
 * "did it run" and "did it work" stay independent of each other.
 */
import { readdirSync } from 'fs';
import path from 'path';
import prisma from '@/lib/prisma';
import { CRON_GRACE_MS, CRON_ROUTES, cronJobName, cronScheduleProblems, countUnhealthyCronJobs, getCronJobStatuses, readCronSchedules, unscheduledCronRoutes } from '@/lib/cronRuns';

const NOW = new Date('2026-08-06T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const HOUR = 60 * 60 * 1000;

/** Every route due daily at 11:00 UTC, the last due time an hour before NOW (inside the grace) and the one judged 25 hours before it. */
const DAILY = 'cron(0 11 * * ? *)';
const LAST_DUE = ago(25 * HOUR);
const schedulesFor = (entries: { job: string; schedule?: string; timezone?: string }[]) =>
    JSON.stringify(entries.map((e) => ({ schedule: DAILY, timezone: 'UTC', ...e })));
const ALL_ROUTES = schedulesFor(CRON_ROUTES.map((job) => ({ job })));

const prevSchedules = process.env.CRON_SCHEDULES;
beforeEach(() => {
    process.env.CRON_SCHEDULES = ALL_ROUTES;
});
afterAll(() => {
    if (prevSchedules === undefined) delete process.env.CRON_SCHEDULES;
    else process.env.CRON_SCHEDULES = prevSchedules;
});

/**
 * Stub the two reads: the last-completed-run aggregate, and the latest-run-per-job
 * scan the error is taken from. `latest` defaults to a clean run for every job.
 */
function stubGroupBy(
    rows: { job: string; finishedAt: Date | null }[],
    latest?: { job: string; success: boolean; error: string | null; finishedAt?: Date | null; failuresByKind?: Record<string, number> | null }[],
) {
    prisma.cronRunLog.groupBy = jest.fn().mockResolvedValue(
        rows.map((r) => ({ job: r.job, _max: { finishedAt: r.finishedAt } })),
    );
    prisma.cronRunLog.findMany = jest.fn().mockResolvedValue(
        latest ?? rows.map((r) => ({ job: r.job, success: true, error: null, finishedAt: r.finishedAt })),
    );
}

/** One job's status. */
const statusOf = async (job: string) => (await getCronJobStatuses(NOW)).find((s) => s.job === job);

describe('cronJobName', () => {
    it('takes the last path segment and ignores the query string', () => {
        expect(cronJobName('http://localhost/api/cron/nightly')).toBe('nightly');
        expect(cronJobName('https://app.example.org/api/cron/qbo-posting?force=1')).toBe('qbo-posting');
    });

    it('tolerates a trailing slash', () => {
        expect(cronJobName('http://localhost/api/cron/nightly/')).toBe('nightly');
    });
});

describe('CRON_ROUTES', () => {
    it('names every route directory under /api/cron/', () => {
        const dir = path.join(__dirname, '../../app/api/cron');
        const routes = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
        expect([...CRON_ROUTES].sort()).toEqual(routes);
    });
});

describe('lateness against the schedule', () => {
    it('is late when the job was due and has not run since', async () => {
        stubGroupBy([{ job: 'nightly', finishedAt: ago(26 * HOUR) }]);
        process.env.CRON_SCHEDULES = schedulesFor([{ job: 'nightly' }]);

        expect(await statusOf('nightly')).toEqual({ job: 'nightly', lastSuccessAt: ago(26 * HOUR), stale: true });
    });

    it('is not late when it ran after it was due', async () => {
        stubGroupBy([{ job: 'nightly', finishedAt: new Date(LAST_DUE.getTime() + 60_000) }]);

        expect((await statusOf('nightly'))?.stale).toBe(false);
    });

    it('is not late while the latest due time is inside the grace', async () => {
        // Due an hour ago and not run yet; the run before it was on time.
        stubGroupBy([{ job: 'nightly', finishedAt: ago(24 * HOUR) }]);

        expect((await statusOf('nightly'))?.stale).toBe(false);
        expect(CRON_GRACE_MS).toBe(2 * HOUR);
    });

    it('turns late once the grace after a missed due time passes', async () => {
        stubGroupBy([{ job: 'nightly', finishedAt: ago(24 * HOUR) }]);

        const statuses = await getCronJobStatuses(new Date(NOW.getTime() + 61 * 60 * 1000));
        expect(statuses.find((s) => s.job === 'nightly')?.stale).toBe(true);
    });

    it('is late when it has never run, once a due time and its grace have passed', async () => {
        stubGroupBy([]);

        expect(await statusOf('qbo-posting')).toEqual({ job: 'qbo-posting', lastSuccessAt: null, stale: true });
        expect(await countUnhealthyCronJobs(NOW)).toBe(CRON_ROUTES.length);
    });

    it('is not late when it has never run and has never been due long enough', async () => {
        stubGroupBy([]);
        // Every 31 February: the schedule never comes due.
        process.env.CRON_SCHEDULES = schedulesFor([{ job: 'nightly', schedule: 'cron(0 0 31 2 ? *)' }]);

        expect((await statusOf('nightly'))?.stale).toBe(false);
    });

    it('reads AWS weekday numbers, 1 as Sunday', async () => {
        // NOW is Thursday 2026-08-06. Due Sundays (AWS 1) at 11:00 UTC: last due 2026-08-02.
        stubGroupBy([{ job: 'nightly', finishedAt: new Date('2026-08-02T11:30:00Z') }]);
        process.env.CRON_SCHEDULES = schedulesFor([{ job: 'nightly', schedule: 'cron(0 11 ? * 1 *)' }]);
        expect((await statusOf('nightly'))?.stale).toBe(false);

        // Due Thursdays (AWS 5): last due 2026-07-30, so a run on 2026-07-29 is late.
        stubGroupBy([{ job: 'nightly', finishedAt: new Date('2026-07-29T11:30:00Z') }]);
        process.env.CRON_SCHEDULES = schedulesFor([{ job: 'nightly', schedule: 'cron(0 11 ? * 5 *)' }]);
        expect((await statusOf('nightly'))?.stale).toBe(true);
    });

    it('reads the year field', async () => {
        stubGroupBy([]);
        process.env.CRON_SCHEDULES = schedulesFor([{ job: 'nightly', schedule: 'cron(0 11 * * ? 2027)' }]);
        expect((await statusOf('nightly'))?.stale).toBe(false);

        process.env.CRON_SCHEDULES = schedulesFor([{ job: 'nightly', schedule: 'cron(0 11 * * ? 2025-2026)' }]);
        expect((await statusOf('nightly'))?.stale).toBe(true);
    });

    describe('nightly at 22:50 America/Chicago across a DST change', () => {
        const nightly = () => {
            process.env.CRON_SCHEDULES = schedulesFor([{ job: 'nightly', schedule: 'cron(50 22 * * ? *)', timezone: 'America/Chicago' }]);
        };

        it('is due at 04:50 UTC after the November fall-back (CST, UTC-6)', async () => {
            nightly();
            // 2026-11-01 is the fall-back; the 2026-11-02 run is due 2026-11-03T04:50Z.
            const at = new Date('2026-11-03T07:00:00Z');
            stubGroupBy([{ job: 'nightly', finishedAt: new Date('2026-11-03T04:49:00Z') }]);
            expect((await getCronJobStatuses(at)).find((s) => s.job === 'nightly')?.stale).toBe(true);
            stubGroupBy([{ job: 'nightly', finishedAt: new Date('2026-11-03T04:51:00Z') }]);
            expect((await getCronJobStatuses(at)).find((s) => s.job === 'nightly')?.stale).toBe(false);
        });

        it('is due at 03:50 UTC before it (CDT, UTC-5)', async () => {
            nightly();
            // The 2026-10-31 run is due 2026-11-01T03:50Z.
            const at = new Date('2026-11-01T06:00:00Z');
            stubGroupBy([{ job: 'nightly', finishedAt: new Date('2026-11-01T03:51:00Z') }]);
            expect((await getCronJobStatuses(at)).find((s) => s.job === 'nightly')?.stale).toBe(false);
            stubGroupBy([{ job: 'nightly', finishedAt: new Date('2026-11-01T03:49:00Z') }]);
            expect((await getCronJobStatuses(at)).find((s) => s.job === 'nightly')?.stale).toBe(true);
        });
    });
});

describe('CRON_SCHEDULES', () => {
    it('unset: one line saying lateness is unknown, and no verdict on any job', async () => {
        delete process.env.CRON_SCHEDULES;
        stubGroupBy([{ job: 'nightly', finishedAt: ago(10 * 24 * HOUR) }]);

        expect(cronScheduleProblems()).toEqual(['Scheduled jobs: CRON_SCHEDULES is not set, so whether any job is late is unknown']);
        const statuses = await getCronJobStatuses(NOW);
        expect(statuses.map((s) => s.stale)).toEqual(CRON_ROUTES.map(() => null));
        expect(await countUnhealthyCronJobs(NOW)).toBe(0);
    });

    it('not JSON: one line saying so, and no verdict on any job', async () => {
        process.env.CRON_SCHEDULES = '[{job: nightly';
        stubGroupBy([]);

        expect(cronScheduleProblems()).toEqual(['Scheduled jobs: CRON_SCHEDULES is not JSON, so whether any job is late is unknown']);
        expect((await getCronJobStatuses(NOW)).every((s) => s.stale === null)).toBe(true);
    });

    it('not a list: one line saying so', () => {
        expect(cronScheduleProblems(readCronSchedules('{"job":"nightly"}'))).toEqual([
            'Scheduled jobs: CRON_SCHEDULES is not a list, so whether any job is late is unknown',
        ]);
    });

    it('a faulty entry gets a line naming the fault and no verdict; the others are judged', async () => {
        process.env.CRON_SCHEDULES = schedulesFor(
            CRON_ROUTES.map((job) =>
                job === 'nightly' ? { job, schedule: 'cron(0 11 * * ?)' }
                : job === 'qbo-posting' ? { job, timezone: 'Mars/Olympus' }
                : job === 'pending-participants' ? { job, schedule: 'cron(0 25 * * ? *)' }
                : { job },
            ),
        );
        stubGroupBy([]);

        const problems = cronScheduleProblems();
        expect(problems).toEqual([
            'Scheduled job nightly: schedule is not a six-field cron() expression',
            expect.stringMatching(/^Scheduled job pending-participants: schedule is not a valid cron expression/),
            'Scheduled job qbo-posting: timezone "Mars/Olympus" is not an IANA zone',
        ]);
        expect(await statusOf('nightly')).toMatchObject({ stale: null });
        expect(await statusOf('qbo-posting')).toMatchObject({ stale: null });
        expect(await statusOf('lifecycle-reconcile')).toMatchObject({ stale: true });
    });

    it('an entry with no job name, and a job listed twice, each get a line', () => {
        const entries = [{ schedule: DAILY, timezone: 'UTC' }, ...CRON_ROUTES.map((job) => ({ job, schedule: DAILY, timezone: 'UTC' })), { job: 'nightly', schedule: DAILY, timezone: 'UTC' }];
        const problems = cronScheduleProblems(readCronSchedules(JSON.stringify(entries)));
        expect(problems).toEqual(['Scheduled jobs: CRON_SCHEDULES entry 1 has no job name', 'Scheduled job nightly: CRON_SCHEDULES lists it more than once']);
    });

    it('a route with no schedule gets a line of its own, and no verdict', async () => {
        process.env.CRON_SCHEDULES = schedulesFor(CRON_ROUTES.filter((job) => job !== 'pending-participants').map((job) => ({ job })));
        stubGroupBy([]);

        expect(unscheduledCronRoutes()).toEqual(['Scheduled job pending-participants: has a route but no schedule in CRON_SCHEDULES']);
        expect(cronScheduleProblems()).toEqual([]);
        expect(await statusOf('pending-participants')).toEqual({ job: 'pending-participants', lastSuccessAt: null, stale: null });
    });

    it('a schedule with no route gets a line, and the job is listed', async () => {
        process.env.CRON_SCHEDULES = schedulesFor([...CRON_ROUTES.map((job) => ({ job })), { job: 'bg-settle' }]);
        stubGroupBy([]);

        expect(cronScheduleProblems()).toEqual(['Scheduled job bg-settle: CRON_SCHEDULES schedules it but there is no such route']);
        expect(await statusOf('bg-settle')).toMatchObject({ stale: true });
    });

    it('every route scheduled: no lines', () => {
        expect(cronScheduleProblems()).toEqual([]);
        expect(unscheduledCronRoutes()).toEqual([]);
    });

    it('schedules unknown: no route counts as unscheduled', () => {
        delete process.env.CRON_SCHEDULES;
        expect(unscheduledCronRoutes()).toEqual([]);
    });
});

describe('getCronJobStatuses', () => {
    it('lists every route, never-completed first, then oldest success first', async () => {
        stubGroupBy([
            { job: 'nightly', finishedAt: ago(26 * HOUR) },
            { job: 'trusted-adult-expiry', finishedAt: ago(2 * HOUR) },
            { job: 'reconcile-shopify', finishedAt: ago(10 * 24 * HOUR) },
        ]);

        const statuses = await getCronJobStatuses(NOW);

        expect(statuses.map((s) => s.job)).toEqual([
            'lifecycle-reconcile', 'pending-participants', 'qbo-posting',
            'reconcile-shopify', 'nightly', 'trusted-adult-expiry',
        ]);
        expect(statuses.filter((s) => !s.stale).map((s) => s.job)).toEqual(['trusted-adult-expiry']);
    });

    it('lists a job with recorded runs that is neither a route nor scheduled, with no verdict', async () => {
        stubGroupBy([{ job: 'person-bg-annual', finishedAt: ago(30 * 24 * HOUR) }]);

        expect(await statusOf('person-bg-annual')).toEqual({ job: 'person-bg-annual', lastSuccessAt: ago(30 * 24 * HOUR), stale: null });
    });

    it('reports the error of a job whose latest run failed outright', async () => {
        stubGroupBy(
            [{ job: 'nightly', finishedAt: ago(3 * 24 * HOUR) }],
            [{ job: 'nightly', success: false, error: 'connection refused', finishedAt: ago(HOUR) }],
        );

        expect(await statusOf('nightly')).toEqual(
            { job: 'nightly', lastSuccessAt: ago(3 * 24 * HOUR), stale: true, lastError: 'connection refused', lastErrorAt: ago(HOUR) },
        );
    });

    it('drops a failure the job has since recovered from', async () => {
        // Latest run is clean, so the older failure is history rather than status.
        stubGroupBy([{ job: 'nightly', finishedAt: ago(2 * HOUR) }]);

        const status = await statusOf('nightly');
        expect(status?.lastError).toBeUndefined();
        expect(status?.stale).toBe(false);
    });

    it('names a failure even when the ledger row recorded no message', async () => {
        // Guard: `error` is nullable, and a row that failed with nothing written must
        // still render a red line rather than silently reading as clean.
        stubGroupBy(
            [{ job: 'nightly', finishedAt: ago(3 * 24 * HOUR) }],
            [{ job: 'nightly', success: false, error: null }],
        );

        expect((await statusOf('nightly'))?.lastError).toBe('unknown error');
    });

    it('lists a job that has runs but never completed one as failing and late', async () => {
        stubGroupBy([], [{ job: 'nightly', success: false, error: 'boom', finishedAt: ago(HOUR) }]);

        expect(await statusOf('nightly')).toEqual({ job: 'nightly', lastSuccessAt: null, stale: true, lastError: 'boom', lastErrorAt: ago(HOUR) });
    });
});

/**
 * The two signals are independent. A sweep that runs every night but cannot process
 * one poison row is NOT the same as a sweep that stopped running, and the ledger has
 * to say so: judging both off `success` alone freezes `lastSuccessAt` on the first
 * permanently-failing row, and the badge then calls a job that ran last night "not
 * running" for as long as the row stays broken.
 */
describe('a run that completed but could not do all of its work', () => {
    beforeEach(() => {
        process.env.CRON_SCHEDULES = schedulesFor([{ job: 'nightly' }]);
    });

    const partial = () =>
        stubGroupBy(
            [{ job: 'nightly', finishedAt: ago(2 * HOUR) }],
            [{ job: 'nightly', success: true, error: '1 item(s) failed', finishedAt: ago(2 * HOUR) }],
        );

    it('is not stale — it ran, so lastSuccessAt keeps moving', async () => {
        partial();

        const status = await statusOf('nightly');
        expect(status?.stale).toBe(false);
        expect(status?.lastSuccessAt).toEqual(ago(2 * HOUR));
    });

    it('still surfaces the error, so the panel does not read as healthy', async () => {
        partial();

        expect((await statusOf('nightly'))?.lastError).toBe('1 item(s) failed');
    });

    it('carries when that run finished', async () => {
        partial();

        expect((await statusOf('nightly'))?.lastErrorAt).toEqual(ago(2 * HOUR));
    });

    it('counts toward the nav badge even though nothing is stale', async () => {
        // Without this the pill goes green on a nightly sweep that fails every row.
        partial();

        expect(await countUnhealthyCronJobs(NOW)).toBe(1);
    });

    it('is counted once when the job is BOTH stale and failing', async () => {
        stubGroupBy(
            [{ job: 'nightly', finishedAt: ago(26 * HOUR) }],
            [{ job: 'nightly', success: false, error: 'connection refused' }],
        );

        expect(await countUnhealthyCronJobs(NOW)).toBe(1);
    });

    it('is failing when its lanes reported failures other than data, even with no error', async () => {
        process.env.CRON_SCHEDULES = schedulesFor([{ job: 'qbo-posting' }]);
        const run = (failuresByKind: Record<string, number>) => stubGroupBy(
            [{ job: 'qbo-posting', finishedAt: ago(2 * HOUR) }],
            [{ job: 'qbo-posting', success: true, error: null, finishedAt: ago(2 * HOUR), failuresByKind }],
        );

        run({ connection: 2, system: 1, data: 5 });
        expect((await statusOf('qbo-posting'))?.lastError).toBe('3 item(s) failed: connection 2, system 1');
        expect(await countUnhealthyCronJobs(NOW)).toBe(1);

        run({ data: 5 });
        expect((await statusOf('qbo-posting'))?.lastError).toBeUndefined();
        expect(await countUnhealthyCronJobs(NOW)).toBe(0);
    });
});
