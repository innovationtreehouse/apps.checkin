import { Cron } from "croner";
import { isTimeZone } from "./attendance/nightlySchedule";
import { config } from "./config";
import prisma from "./prisma";

/** The routes under /api/cron/, one per job; a test keeps this list equal to the route directories. */
export const CRON_ROUTES = [
    "lifecycle-reconcile",
    "nightly",
    "pending-participants",
    "post-event",
    "qbo-posting",
    "reconcile-shopify",
    "trusted-adult-expiry",
] as const;

/** How long after a due time a job has to complete its run before it counts as late. */
export const CRON_GRACE_MS = 2 * 60 * 60 * 1000;

/** The jobs `CRON_SCHEDULES` lists, each with its parsed schedule where the entry is valid, and a line per fault. */
export type CronSchedules = { listed: Set<string>; schedules: Map<string, Cron>; problems: string[] } | { listed: null; problems: string[] };

/**
 * An AWS six-field `cron(minute hour day-of-month month day-of-week year)` expression as a croner seven-part
 * pattern, or what is wrong with it. Croner reads `?` as "the current time", so it becomes `*`.
 */
function cronerPattern(schedule: unknown): string | { fault: string } {
    const fields = typeof schedule === "string" ? /^cron\((.*)\)$/.exec(schedule.trim())?.[1].trim().split(/\s+/) : undefined;
    if (!fields || fields.length !== 6) return { fault: "is not a six-field cron() expression" };
    return ["0", ...fields.map((f) => (f === "?" ? "*" : f))].join(" ");
}

/** Parses one entry, or says what is wrong with it. */
function readEntry(entry: unknown): { job: string; cron: Cron } | { job?: string; fault: string } {
    if (typeof entry !== "object" || entry === null || !("job" in entry) || typeof entry.job !== "string") return { fault: "has no job name" };
    const { job } = entry;
    const timezone = "timezone" in entry ? entry.timezone : undefined;
    if (typeof timezone !== "string" || !isTimeZone(timezone)) return { job, fault: `timezone ${JSON.stringify(timezone)} is not an IANA zone` };
    const pattern = cronerPattern("schedule" in entry ? entry.schedule : undefined);
    if (typeof pattern !== "string") return { job, fault: `schedule ${pattern.fault}` };
    try {
        // AWS numbers weekdays 1=SUN..7=SAT, croner's Quartz numbering.
        return { job, cron: new Cron(pattern, { timezone, mode: "7-part", alternativeWeekdays: true }) };
    } catch (err) {
        return { job, fault: `schedule is not a valid cron expression (${err instanceof Error ? err.message : String(err)})` };
    }
}

/**
 * The schedules infrastructure runs, from `CRON_SCHEDULES` (`[{job, schedule, timezone}]`, AWS `cron(...)` expressions).
 * Unset or unreadable: `listed` is null and no job's lateness is known. A faulty entry is listed with no schedule.
 */
export function readCronSchedules(raw: string | null = config.cronSchedules()): CronSchedules {
    if (!raw) return { listed: null, problems: ["Scheduled jobs: CRON_SCHEDULES is not set, so whether any job is late is unknown"] };
    let entries: unknown;
    try {
        entries = JSON.parse(raw);
    } catch {
        return { listed: null, problems: ["Scheduled jobs: CRON_SCHEDULES is not JSON, so whether any job is late is unknown"] };
    }
    if (!Array.isArray(entries)) return { listed: null, problems: ["Scheduled jobs: CRON_SCHEDULES is not a list, so whether any job is late is unknown"] };

    const listed = new Set<string>();
    const schedules = new Map<string, Cron>();
    const problems: string[] = [];
    entries.forEach((entry: unknown, i) => {
        const read = readEntry(entry);
        if (read.job !== undefined && listed.has(read.job)) {
            problems.push(`Scheduled job ${read.job}: CRON_SCHEDULES lists it more than once`);
            schedules.delete(read.job);
            return;
        }
        if (read.job !== undefined) listed.add(read.job);
        if ("cron" in read) schedules.set(read.job, read.cron);
        else problems.push(read.job === undefined ? `Scheduled jobs: CRON_SCHEDULES entry ${i + 1} ${read.fault}` : `Scheduled job ${read.job}: ${read.fault}`);
    });
    return { listed, schedules, problems };
}

/** The Problems lines about the schedules themselves: `CRON_SCHEDULES` unset or faulty, and a job it schedules that has no route. */
export function cronScheduleProblems(schedules: CronSchedules = readCronSchedules()): string[] {
    if (schedules.listed === null) return schedules.problems;
    const routes = new Set<string>(CRON_ROUTES);
    return [
        ...schedules.problems,
        ...[...schedules.listed].filter((j) => !routes.has(j)).map((j) => `Scheduled job ${j}: CRON_SCHEDULES schedules it but there is no such route`),
    ];
}

/** A line for each route `CRON_SCHEDULES` does not schedule; none while the schedules are unknown. */
export function unscheduledCronRoutes(schedules: CronSchedules = readCronSchedules()): string[] {
    const { listed } = schedules;
    if (listed === null) return [];
    return CRON_ROUTES.filter((r) => !listed.has(r)).map((r) => `Scheduled job ${r}: has a route but no schedule in CRON_SCHEDULES`);
}

/**
 * The due time a job's run must follow to be on time: the latest one at least the grace before `now`, so a run due
 * within the grace is judged against the one before it. Null when the schedule has never come due.
 */
export function lastDueAt(cron: Cron, now: Date): Date | null {
    return cron.previousRuns(1, new Date(now.getTime() - CRON_GRACE_MS))[0] ?? null;
}

/**
 * Two independent signals per job, because "did it run" and "did it work" are
 * different questions and one boolean cannot answer both:
 *   - `lastSuccessAt`/`stale` — did the sweep RUN on time. Late (`stale`) when no run has completed since its last
 *     due time (see {@link lastDueAt}), a job that has never run included; null when its schedule is unknown.
 *     Only a run that never completed (a throw, or the route's own error envelope) holds `lastSuccessAt` back.
 *   - `lastError` — was the latest run CLEAN. Set from that run's error, or from its
 *     failures by kind other than `data`, so a sweep that ran last night and failed
 *     4 rows reads as on-time-but-unhealthy rather than as stopped. A failure the job has since recovered from is
 *     history, not a status: the next clean run clears it.
 */
export type CronJobStatus = { job: string; lastSuccessAt: Date | null; stale: boolean | null; lastError?: string; lastErrorAt?: Date };

/** Route slug for the run ledger: the last path segment of /api/cron/<job>. */
export function cronJobName(url: string): string {
    const path = new URL(url).pathname.replace(/\/+$/, "");
    return path.slice(path.lastIndexOf("/") + 1) || "unknown";
}

/**
 * Records one completed cron run, then purges rows older than 90 days.
 *
 * `success` means the run COMPLETED, not that it was clean — pass an `error`
 * alongside `success: true` for a sweep that finished but could not process every
 * row. See {@link CronJobStatus}. `failuresByKind` counts the run's failed items per failure kind.
 *
 * Never throws and never rethrows: recording that a job ran must not change
 * whether the job ran or what it returned. A failed write degrades the System
 * Status panel, not the sweep.
 *
 * ponytail: the TTL purge runs inline on each write rather than from its own
 * sweep — writes are ~9/day, and a cron to prune the cron log would be the exact
 * circularity this table exists to detect. Same pattern as logIntegrationError.
 */
export async function recordCronRun(job: string, startedAt: Date, success: boolean, error?: unknown, failuresByKind?: Record<string, number>) {
    try {
        await prisma.cronRunLog.create({
            data: {
                job,
                startedAt,
                success,
                error: error === undefined ? null : error instanceof Error ? error.message : String(error),
                ...(failuresByKind ? { failuresByKind } : {}),
            },
        });

        const ninetyDaysAgo = new Date();
        ninetyDaysAgo.setUTCDate(ninetyDaysAgo.getUTCDate() - 90);
        await prisma.cronRunLog.deleteMany({ where: { finishedAt: { lt: ninetyDaysAgo } } });
    } catch (writeError) {
        console.error("Failed to record cron run:", writeError);
    }
}

/**
 * Most recent COMPLETED run per job — the "did it run" half. A partial sweep counts:
 * it ran, so it must not read as stopped. Whether it was clean is {@link lastRunByJob}.
 */
async function lastSuccessByJob(): Promise<Map<string, Date>> {
    const rows = await prisma.cronRunLog.groupBy({
        by: ["job"],
        where: { success: true },
        _max: { finishedAt: true },
    });

    const out = new Map<string, Date>();
    for (const r of rows) if (r._max.finishedAt) out.set(r.job, r._max.finishedAt);
    return out;
}

/**
 * Latest run per job whatever its outcome — the "did it work" half. Read for its
 * `error`, which a partial sweep sets while still recording a completed run.
 *
 * `distinct` after an ordered scan rather than a correlated subquery: the table is
 * ~one row per job per day under a 90-day TTL, so there is nothing worth optimising.
 */
async function lastRunByJob() {
    const rows = await prisma.cronRunLog.findMany({
        orderBy: [{ job: "asc" }, { finishedAt: "desc" }],
        distinct: ["job"],
        select: { job: true, success: true, error: true, failuresByKind: true, finishedAt: true },
    });
    return new Map(rows.map((r) => [r.job, r]));
}

/**
 * The latest run's failures by kind as an error, e.g. "3 item(s) failed: connection 2, system 1",
 * or null when it has none. `data` failures wait in finance's queue, so they do not count.
 */
export function failuresError(failuresByKind: unknown): string | null {
    if (!failuresByKind || typeof failuresByKind !== "object" || Array.isArray(failuresByKind)) return null;
    const counts = Object.entries(failuresByKind).filter(
        (entry): entry is [string, number] => entry[0] !== "data" && typeof entry[1] === "number" && entry[1] > 0,
    );
    if (counts.length === 0) return null;
    const total = counts.reduce((sum, [, n]) => sum + n, 0);
    return `${total} item(s) failed: ${counts.map(([kind, n]) => `${kind} ${n}`).join(", ")}`;
}

/**
 * Every route, every job `CRON_SCHEDULES` lists and every job that has recorded a run, those that never completed a
 * run first and then oldest success first, so the problems are at the top of the panel. Carries the latest run's
 * error — a red row that names what broke is actionable; one that only says "stopped" sends the reader to CloudWatch.
 *
 * The two halves are read independently on purpose: a sweep that ran last night and
 * failed 4 of 200 rows gets a fresh `lastSuccessAt` AND a `lastError`. Judging both
 * off one flag is what let "9 of 10 rows processed" render as "job not running".
 */
export async function getCronJobStatuses(now: Date = new Date(), schedules: CronSchedules = readCronSchedules()): Promise<CronJobStatus[]> {
    const [successes, latestRuns] = await Promise.all([lastSuccessByJob(), lastRunByJob()]);
    const jobs = new Set<string>([...CRON_ROUTES, ...(schedules.listed ?? []), ...latestRuns.keys()]);

    return [...jobs]
        .map((job): CronJobStatus => {
            const lastSuccessAt = successes.get(job) ?? null;
            const cron = schedules.listed === null ? undefined : schedules.schedules.get(job);
            const dueAt = cron ? lastDueAt(cron, now) : null;
            // Only the LATEST run's error is a status; the next clean run clears it.
            const latest = latestRuns.get(job);
            const failures = latest ? failuresError(latest.failuresByKind) : null;
            const unclean = latest && (latest.error !== null || !latest.success || failures !== null);
            return {
                job,
                lastSuccessAt,
                stale: cron ? dueAt !== null && (lastSuccessAt === null || lastSuccessAt < dueAt) : null,
                ...(unclean ? { lastError: latest.error ?? failures ?? "unknown error", lastErrorAt: latest.finishedAt } : {}),
            };
        })
        .sort((a, b) => (a.lastSuccessAt?.getTime() ?? -Infinity) - (b.lastSuccessAt?.getTime() ?? -Infinity) || a.job.localeCompare(b.job));
}

/**
 * Count of jobs needing attention — the nav-badge number. BOTH halves: a job that
 * is late, and a job that runs nightly but cannot finish its work. Counting
 * only staleness would let a sweep fail every row forever behind a green pill.
 *
 * ponytail: shares getCronJobStatuses' two reads rather than keeping a leaner
 * aggregate for the nav-poll path — the panel's "failure detail" IS half the badge,
 * so a second query shape would only be the same reads spelled twice.
 */
export async function countUnhealthyCronJobs(now: Date = new Date()): Promise<number> {
    return (await getCronJobStatuses(now)).filter((j) => j.stale || j.lastError).length;
}
