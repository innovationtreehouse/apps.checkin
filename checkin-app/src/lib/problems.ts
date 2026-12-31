import { ServiceError, type StuckItem } from "@checkin/component-kit";
import { personActor, recordAudit } from "@/lib/auditActor";
import { config } from "@/lib/config";
import { cronScheduleProblems, getCronJobStatuses, unscheduledCronRoutes, type CronJobStatus } from "@/lib/cronRuns";
import type { TxClient } from "@/lib/db-client";
import { emailList } from "@/lib/emailRecipients";
import { dismissOutboxEmail, OUTBOX_LIBRARY, outboxStuckItems, retryOutboxEmail } from "@/lib/emailOutbox";
import { clearUndeliverableAddress, retryUndeliverableAddress, undeliverableAddressItems } from "@/lib/emailUndeliverable";
import { UNDELIVERABLE_LIBRARY } from "@/lib/emailUndeliverableLabel";
import { EMAIL_FAILURE_SOURCES, logger } from "@/lib/logger";
import prisma from "@/lib/prisma";
import { SETTLE_ON_PAGE, settledOnPage, shopifyReadErrorText, unreadLine } from "@/lib/problemsLines";
import type { LibraryName, StepTable } from "@/lib/problemsSteps";
import { RetryDismissed } from "@/lib/problemRetryDismissed";
import { currentPostingWarnings } from "@/lib/finance/postingRuns";
import { checkEmailStuckItems, retryCheckEmail } from "@/lib/membership/positionCheck";
import { DRIFT_LIBRARY, driftProblemItems, retryDrift } from "@/lib/lifecycleDrift";
import { retrySignIn, SIGN_IN_LIBRARY, signInFailureItems } from "@/lib/signInFailures";
import { orgToday, resolveDisplayTimezone } from "@/lib/appSettings";
import { outreachNotOwed } from "@/lib/outreach/outbox";
import { inLapseWarningWindow, nextYearStart, upcomingCheckLapses } from "@/lib/membership/upcomingCheckLapses";
import { formatDate, formatDateOnly, formatDateTime } from "@/lib/time";
import { SAME_NIGHT_MS } from "@/lib/visitTimes";

/** The name the Problems list gives the receipt library's items. */
export const RECEIPT_LIBRARY = "receipt";

/**
 * One stuck item on the Problems list, named by the library that holds it, with a line saying what it is where the library gives one.
 * An `alert` is a raised condition rather than a failed step: nothing to retry, so it offers Dismiss only, a dismissal acknowledges it
 * until the next daily check, and the daily email lists it by its line from when it is raised.
 */
export interface Problem extends StuckItem {
    library: string;
    detail?: string;
    alert?: true;
}

/** The person who pressed Retry. */
type ProblemRetrier = { userId: number; username: string | null };

type Retry = (item: { id: string; step: string }, by: ProblemRetrier) => Promise<void>;

/** A library's own record of a dismissal, written in the dismissal's transaction, or in its own database as its last write. */
type Dismiss = (tx: TxClient, item: { id: string; step: string; failedAt: Date }) => Promise<void>;

/**
 * Resends one stuck outbox email. An outreach message whose recipient now fails the send-time checks
 * is dismissed in the name of the person who pressed Retry, not sent.
 */
async function retryOutbox(item: { id: string; step: string }, by: ProblemRetrier): Promise<void> {
    const notOwed = await outreachNotOwed(item.id);
    if (notOwed) {
        await dismissProblem({ library: OUTBOX_LIBRARY, ...item }, { userId: by.userId }, notOwed);
        throw new RetryDismissed(notOwed);
    }
    await retryOutboxEmail(item);
}

/** What the Problems list calls on each source, and the source's own Problems lines where it has them. */
interface SourcePorts<Step extends string = string> {
    read: () => Promise<(StuckItem<Step> & { detail?: string; alert?: true })[]>;
    retry: Retry;
    dismiss?: Dismiss;
    notices?: () => Promise<Notice[]>;
}

/** A package library with its own database, named in `LibrarySteps`, reading only the steps listed there for it. */
type PackageSource = { [L in LibraryName]: SourcePorts<string & keyof StepTable<unknown>[L]> & { library: L; env: string } }[LibraryName];

/** A source in the app's own database. */
type AppSource = SourcePorts & { library: string; env?: undefined };

/** Every source on the Problems list. A package library with no database configured is not read; an app source always is. */
const SOURCES: (PackageSource | AppSource)[] = [
    {
        library: RECEIPT_LIBRARY,
        env: "RECEIPT_DATABASE_URL",
        read: async () => (await import("@checkin/receipt")).stuckItems(),
        retry: async (item, by) => (await import("@checkin/receipt")).retryStuckItem(item, by),
        dismiss: async (_tx, { id, step }) => (await import("@checkin/receipt")).dismissStuckItem({ id, step }),
        notices: async () => (await (await import("@checkin/receipt")).problemNotices()).map((text) => ({ text, href: null })),
    },
    {
        library: "workflow mapping",
        env: "WORKFLOW_MAPPING_DATABASE_URL",
        read: async () => (await import("@checkin/workflow-mapping")).stuckItems(),
        retry: async (item) => (await import("@checkin/workflow-mapping")).retryStuckItem(item),
        notices: async () => (await import("@checkin/workflow-mapping")).problemNotices(),
    },
    {
        library: "expense",
        env: "EXPENSE_DATABASE_URL",
        read: async () => (await import("@checkin/expense")).stuckItems(),
        retry: async (item, by) => (await import("@checkin/expense")).retryStuckItem(item, by),
    },
    {
        library: "gifts",
        env: "BULK_DONATION_DATABASE_URL",
        read: async () => (await import("@checkin/bulk-donation")).stuckItems(),
        retry: async (item) => (await import("@checkin/bulk-donation")).retryStuckItem(item),
    },
    {
        library: "income",
        env: "INCOME_DATABASE_URL",
        read: async () => (await import("@checkin/income")).stuckItems(),
        retry: async (item, by) => (await import("@checkin/income")).retryStuckItem(item, by),
    },
    {
        library: "membership",
        read: async () => [
            ...(await (await import("@/lib/membership/settleHouseholdBg")).stuckSettles()),
            ...(await (await import("@/lib/membership/clearanceSteps")).stuckClearanceSteps()),
        ],
        retry: async (item) => {
            const steps = await import("@/lib/membership/clearanceSteps");
            if (steps.isClearanceStepName(item.step)) return steps.retryClearanceStep(item);
            return (await import("@/lib/membership/settleHouseholdBg")).retryStuckSettle(item);
        },
    },
    {
        library: "local inventory",
        env: "LOCAL_INVENTORY_DATABASE_URL",
        read: async () => (await import("@checkin/local-inventory")).stuckItems(),
        retry: async (item) => {
            if (await loadGift(item.id)) return;
            await (await import("@checkin/local-inventory")).retryStuckItem(item);
        },
    },
    {
        library: "background check",
        read: checkEmailStuckItems,
        retry: retryCheckEmail,
    },
    {
        library: OUTBOX_LIBRARY,
        read: () => outboxStuckItems(),
        retry: retryOutbox,
        dismiss: (tx, item) => dismissOutboxEmail(tx, item),
    },
    {
        library: UNDELIVERABLE_LIBRARY,
        read: undeliverableAddressItems,
        retry: retryUndeliverableAddress,
        dismiss: clearUndeliverableAddress,
    },
    {
        library: DRIFT_LIBRARY,
        read: driftProblemItems,
        retry: retryDrift,
    },
    {
        library: SIGN_IN_LIBRARY,
        read: signInFailureItems,
        retry: retrySignIn,
    },
];

const isWired = (s: { env?: string }): boolean => !s.env || Boolean(process.env[s.env]);

/**
 * Retries a `donation:<id>` load through bulk-donation, as the gift page's "Load again" does, so a
 * refused or returned gift is refused and a loaded one is marked loaded. False for any other item.
 */
async function loadGift(id: string): Promise<boolean> {
    const giftId = /^donation:(\d+)$/.exec(id)?.[1];
    if (!giftId || !process.env.BULK_DONATION_DATABASE_URL) return false;
    const gifts = await import("@checkin/bulk-donation");
    await gifts.manualInKindService.loadInventory(await gifts.getOrgId(), Number(giftId));
    return true;
}

/** The database env var of each library the Problems list reads. */
export const LIBRARY_DB_VARS = SOURCES.flatMap((s) => (s.env ? [s.env] : []));

/** A count line on the Problems list, with the page that shows its detail where there is one. */
export interface Notice {
    text: string;
    href: string | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const BOARD_AFTER_MS = 14 * DAY_MS;

/** The span the failed-email count covers: after `from`, up to and including `to`, named in the line by `label`. */
export interface EmailWindow {
    from: Date;
    to: Date;
    label: string;
}

const lastDay = (now: Date): EmailWindow => ({ from: new Date(now.getTime() - DAY_MS), to: now, label: "in the last day" });

/**
 * Email sends logged as failed (lib/emailTransport.ts, lib/notifications.ts, lib/postEventEmails.ts), as counts
 * only. With a window: those in it except a note written already resolved, and apart from them those still not
 * marked resolved from before both the window and the day before its end, so a daily email that was never sent
 * leaves its failures nudged every night until resolved. With no window: every one not yet marked resolved on
 * Link Status, whatever its age.
 */
async function emailFailureNotices(window: EmailWindow | null): Promise<Notice[]> {
    const source = { in: [...EMAIL_FAILURE_SOURCES] };
    if (!window) {
        const open = await prisma.integrationErrorLog.count({ where: { source, resolvedAt: null } });
        return open > 0 ? [{ text: `Emails failed to send and not yet marked resolved: ${open}`, href: "/system-status/links" }] : [];
    }
    const olderThan = new Date(Math.min(window.from.getTime(), window.to.getTime() - DAY_MS));
    const [failed, olderUnresolved] = await Promise.all([
        prisma.integrationErrorLog.count({
            where: {
                source,
                timestamp: { gt: window.from, lte: window.to },
                OR: [{ resolvedAt: null }, { resolvedAt: { gt: prisma.integrationErrorLog.fields.timestamp } }],
            },
        }),
        prisma.integrationErrorLog.count({ where: { source, resolvedAt: null, timestamp: { lte: olderThan } } }),
    ]);
    return [
        ...(failed > 0 ? [{ text: `Emails failed to send: ${failed} ${window.label}`, href: "/system-status/links" }] : []),
        ...(olderUnresolved > 0 ? [{ text: `Failed emails not yet resolved, older than a day: ${olderUnresolved}`, href: "/system-status/links" }] : []),
    ];
}

/** When the latest nightly run before `before` started, or null if none is recorded. */
async function previousNightlyStart(before: Date): Promise<Date | null> {
    const previous = await prisma.cronRunLog.findFirst({
        where: { job: "nightly", startedAt: { lt: before } },
        orderBy: { startedAt: "desc" },
        select: { startedAt: true },
    });
    return previous?.startedAt ?? null;
}

/**
 * The start of the first run of the night the previous nightly run belongs to. The daily email's failed-email span
 * runs from it to the start of this run, so consecutive emails cover every moment once, even when a second run that
 * night sent no email.
 */
async function previousNightStart(previous: Date): Promise<Date> {
    const first = await prisma.cronRunLog.findFirst({
        where: { job: "nightly", startedAt: { gte: new Date(previous.getTime() - SAME_NIGHT_MS), lte: previous } },
        orderBy: { startedAt: "asc" },
        select: { startedAt: true },
    });
    return first?.startedAt ?? previous;
}

/** How long the Shopify store copy may go without a completed scheduled read before it is listed. */
export const SHOPIFY_READ_STALE_AFTER_MS = 26 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

/** Where the system status page shows the Shopify reader's diagnostics, with its latest run's full error. */
export const SHOPIFY_READER_DIAGNOSTICS_HREF = "/system-status/health#shopify-reader";
/**
 * The Shopify reader's line: its latest scheduled read failed or was cut off, which
 * links to its diagnostics; or none has completed recently or ever, which links to
 * the payments page, where a sync can be started.
 */
async function shopifyReaderNotices(now: Date): Promise<Notice[]> {
    const { scheduledReadState } = await import("@/lib/shopifyRead/client");
    const state = await scheduledReadState();
    if (!state) return [];
    const line = (text: string): Notice[] => [{ text, href: "/finance-ops/payments" }];
    const { latestStatus, latestError, lastCompletedAt } = state;
    if (latestStatus === "FAILED" || latestStatus === "ABANDONED") {
        const what = latestStatus === "FAILED" ? "Shopify daily read failed" : "Shopify daily read was cut off before it finished";
        return [{ text: latestError ? `${what}: ${shopifyReadErrorText(latestError)}` : what, href: SHOPIFY_READER_DIAGNOSTICS_HREF }];
    }
    if (!lastCompletedAt) return line("Shopify store copy has never been read");
    const age = now.getTime() - lastCompletedAt.getTime();
    return age > SHOPIFY_READ_STALE_AFTER_MS ? line(`Shopify store copy is ${Math.floor(age / HOUR_MS)} hours old`) : [];
}

/** Above this many unpaid payouts, the Problems list gives one count line instead of one line each. */
export const UNPAID_PAYOUT_LINES_MAX = 5;

/** A line for each payout the Shopify reader no longer re-reads that is still not paid. */
async function unpaidPayoutNotices(now: Date): Promise<Notice[]> {
    const { unpaidPayoutsPastRereadWindow, PAYOUT_REREAD_WINDOW_DAYS } = await import("@/lib/shopifyRead/client");
    const [payouts, timeZone] = await Promise.all([unpaidPayoutsPastRereadWindow(now), resolveDisplayTimezone()]);
    const day = (at: Date) => formatDate(at, { timeZone, dateStyle: "medium" });
    const after = `after ${PAYOUT_REREAD_WINDOW_DAYS} days`;
    const line = (text: string): Notice => ({ text, href: "/income/payouts" });
    if (payouts.length > UNPAID_PAYOUT_LINES_MAX) {
        return [line(`${payouts.length} Shopify payouts still not paid ${after}, oldest ${day(payouts[0].issuedAt)}`)];
    }
    return payouts.map((p) => {
        const status = p.status ? `still ${p.status.toLowerCase().replaceAll("_", " ")}` : "still with no status";
        return line(`Shopify payout of ${day(p.issuedAt)} ${status} ${after}`);
    });
}

/** The count lines read outside the libraries, each named by `library` in `unread` when its read fails. */
const COUNT_SOURCES: { library: string; notices: (now: Date, emailWindow: EmailWindow | null) => Promise<Notice[]> }[] = [
    { library: "email", notices: (_now, emailWindow) => emailFailureNotices(emailWindow) },
    { library: "Shopify reader", notices: shopifyReaderNotices },
    { library: "Shopify payouts", notices: unpaidPayoutNotices },
    { library: "agreement files", notices: async () => (await import("@/lib/membership/agreementFileCheck")).agreementFileNotices() },
    { library: "scheduled jobs", notices: async () => cronScheduleProblems().map((text) => ({ text, href: null })) },
];

/** Where the compliance page lists the checks that lapse when the next membership year starts. */
export const UPCOMING_LAPSES_HREF = "/membership-audit/compliance#upcoming-lapses";

/** The count of check-obligated adults whose check lapses when the next membership year starts, inside the warning window. */
async function upcomingLapseNotices(now: Date): Promise<Notice[]> {
    const [settings, today] = await Promise.all([
        prisma.boardSettings.findUnique({ where: { id: 1 }, select: { orgMembershipYearBoundary: true, bgRecheckMonths: true } }),
        orgToday(now),
    ]);
    const boundary = settings?.orgMembershipYearBoundary;
    if (!boundary || !inLapseWarningWindow(today, nextYearStart(boundary, today))) return [];
    const lapses = await upcomingCheckLapses(prisma, settings, today);
    if (!lapses.policySet || lapses.people.length === 0) return [];
    const n = lapses.people.length;
    const on = formatDateOnly(lapses.boundary, { dateStyle: "medium" });
    const text = n === 1 ? `1 adult's background check lapses on ${on}` : `${n} adults' background checks lapse on ${on}`;
    return [{ text, href: UPCOMING_LAPSES_HREF }];
}

/** Count lines shown on the Problems page and never in the daily email. */
const PAGE_ONLY_COUNT_SOURCES: typeof COUNT_SOURCES = [
    { library: "background-check lapses", notices: upcomingLapseNotices },
    { library: "unscheduled jobs", notices: async () => unscheduledCronRoutes().map((text) => ({ text, href: null })) },
];

/**
 * Runs one listed item's step once, through the library the Problems list names it by. A library
 * that is not listed or has no database answers 404; the library's own retry answers the rest.
 */
export async function retryProblem({ library, step, id }: { library: string; step: string; id: string }, by: ProblemRetrier): Promise<void> {
    const source = SOURCES.find((s) => s.library === library && isWired(s));
    if (!source) throw new ServiceError(404, "No such library on the Problems list");
    try {
        await source.retry({ id, step }, by);
    } finally {
        cachedCount = null;
    }
}

/** The person who pressed Dismiss. */
type ProblemDismisser = { userId: number };

/**
 * Takes one listed item off the Problems list, kept against the item's current `failedAt`, with its PROBLEM_DISMISS
 * audit row in the same transaction. A failed step stays off when a later retry fails, is listed again only if it
 * succeeds and later fails, and needs a note saying how it was handled (400 without one); an alert is acknowledged
 * until the next daily check, its note optional. An item not listed now, already dismissed included, answers 404,
 * and one a person settles on its own page answers 409.
 */
export async function dismissProblem({ library, step, id }: { library: string; step: string; id: string }, by: ProblemDismisser, note?: string): Promise<void> {
    const source = SOURCES.find((s) => s.library === library && isWired(s));
    if (!source) throw new ServiceError(404, "No such library on the Problems list");
    const since = await acknowledgedSince(new Date());
    const [item] = await withoutDismissed((await source.read()).filter((i) => i.step === step && i.id === id).map((i) => ({ ...i, library })), since);
    if (!item) throw new ServiceError(404, "No such item on the Problems list");
    if (settledOnPage(item)) throw new ServiceError(409, SETTLE_ON_PAGE);
    if (!item.alert && !note?.trim()) throw new ServiceError(400, "Dismissing a failed step needs a note saying how it was handled");
    await prisma.$transaction(async (tx) => {
        const key = { library, step, itemId: id, failedAt: item.failedAt };
        // An alert listed again after the daily check already has a row: the new acknowledgement restamps it.
        const renewed = item.alert
            ? (await tx.problemDismissal.updateMany({ where: { ...key, dismissedAt: { lte: since } }, data: { dismissedById: by.userId, dismissedAt: new Date(), note: note ?? null } })).count
            : 0;
        const count = renewed || (await tx.problemDismissal.createMany({ data: [{ ...key, dismissedById: by.userId, note }], skipDuplicates: true })).count;
        // A concurrent press dismissed it first, and wrote the audit row.
        if (count === 0) throw new ServiceError(404, "No such item on the Problems list");
        await recordAudit(tx, personActor(by.userId), {
            action: "CREATE",
            tableName: "PROBLEM_DISMISS",
            affectedEntityId: 0,
            newData: { library, step, id, note },
        });
        // Last, so a library writing to its own database does so only after every write that can still roll back.
        await source.dismiss?.(tx, { step, id, failedAt: item.failedAt });
    });
    cachedCount = null;
}

/** What a dismissal is keyed by: the item's library, step and id, and the `failedAt` it was listed with. */
export type DismissalKey = Pick<Problem, "library" | "step" | "id" | "failedAt" | "alert" | "settledOnPage">;

/**
 * Since when an alert's acknowledgement still hides it: the start of the latest daily check (the nightly run), or
 * a day before `now` when that is later, so a nightly run that stops running cannot keep a condition hidden.
 */
export async function acknowledgedSince(now: Date): Promise<Date> {
    const latest = await prisma.cronRunLog.findFirst({ where: { job: "nightly" }, orderBy: { startedAt: "desc" }, select: { startedAt: true } });
    return new Date(Math.max(latest?.startedAt.getTime() ?? 0, now.getTime() - DAY_MS));
}

/**
 * The items no person has dismissed at their current `failedAt`, in order. An alert's dismissal hides it only when
 * made after `since` (read by `acknowledgedSince` when not given), so a condition still true is listed again. No
 * dismissal hides an item a person settles on its own page.
 */
export async function withoutDismissed<T extends DismissalKey>(items: T[], since?: Date): Promise<T[]> {
    if (items.length === 0) return items;
    const dismissed = await prisma.problemDismissal.findMany({
        where: { OR: items.map((i) => ({ library: i.library, step: i.step, itemId: i.id, failedAt: i.failedAt })) },
        select: { library: true, step: true, itemId: true, failedAt: true, dismissedAt: true },
    });
    if (dismissed.length === 0) return items;
    const acknowledgedAfter = items.some((i) => i.alert) ? (since ?? (await acknowledgedSince(new Date()))).getTime() : 0;
    const key = (library: string, step: string, id: string, failedAt: Date) => JSON.stringify([library, step, id, failedAt.getTime()]);
    const dismissedAt = new Map(dismissed.map((d) => [key(d.library, d.step, d.itemId, d.failedAt), d.dismissedAt.getTime()]));
    return items.filter((i) => {
        const at = dismissedAt.get(key(i.library, i.step, i.id, i.failedAt));
        return at === undefined || settledOnPage(i) || (i.alert === true && at <= acknowledgedAfter);
    });
}

/**
 * Every stuck item across the receipt flow and membership that no person has dismissed (an alert: acknowledged
 * after `acknowledgedSince`, read from the nightly runs unless given), oldest first, and the
 * count lines (`notices`): the libraries' own, failed email sends (with `forPage`, every one not marked resolved;
 * otherwise those in `emailWindow`, the day before `now` unless given, and those older still not marked resolved), the Shopify reader's, unpaid Shopify payouts, agreement files failing the nightly check, and faults in the job schedules, plus the
 * page-only lines when `forPage` is set. With `withNotices: false` only the items are read, and `notices` is empty.
 * A source whose read fails is named in `unread`.
 */
export async function getProblems(
    now = new Date(),
    {
        forPage = false,
        emailWindow = lastDay(now),
        acknowledgedSince: since,
        withNotices = true,
    }: { forPage?: boolean; emailWindow?: EmailWindow; acknowledgedSince?: Date; withNotices?: boolean } = {},
): Promise<{ items: Problem[]; unread: string[]; notices: Notice[] }> {
    const sources = SOURCES.filter(isWired);
    const countSources = !withNotices ? [] : forPage ? [...COUNT_SOURCES, ...PAGE_ONLY_COUNT_SOURCES] : COUNT_SOURCES;
    const results = await Promise.allSettled([
        ...sources.map(async (s) => ({
            items: await s.read(),
            notices: withNotices && s.notices ? await s.notices() : [],
        })),
        ...countSources.map(async (c) => ({ items: [], notices: await c.notices(now, forPage ? null : emailWindow) })),
    ]);
    const items: Problem[] = [];
    const unread: string[] = [];
    const notices: Notice[] = [];
    results.forEach((result, i) => {
        const library = i < sources.length ? sources[i].library : countSources[i - sources.length].library;
        if (result.status === "fulfilled") {
            items.push(...result.value.items.map((item) => ({ ...item, library })));
            notices.push(...result.value.notices);
        } else {
            logger.error(i < sources.length ? `[problems] could not read the stuck items in ${library}:` : `[problems] could not read the ${library} line:`, result.reason);
            unread.push(library);
        }
    });
    const listed = await withoutDismissed(items, since ?? (await acknowledgedSince(now)));
    listed.sort((a, b) => a.failedAt.getTime() - b.failedAt.getTime());
    return { items: listed, unread, notices };
}

/** How long the nav reuses one Problems count before reading the libraries again. */
export const PROBLEMS_COUNT_TTL_MS = 60 * 1000;
let cachedCount: { at: number; count: Promise<number> } | null = null;

/**
 * The listed items stuck more than a day, alerts included once a day old, plus one for each library whose items could
 * not be read, for the nav's System Status pill. Dismissed items are already off the list; count lines are not items, so
 * they are neither read nor counted. Shared across viewers for `PROBLEMS_COUNT_TTL_MS`, and dropped by a retry or
 * dismissal; a failed read is not kept.
 */
export function countProblems(now = new Date()): Promise<number> {
    const age = cachedCount ? now.getTime() - cachedCount.at : -1;
    if (cachedCount && age >= 0 && age < PROBLEMS_COUNT_TTL_MS) return cachedCount.count;
    const entry = {
        at: now.getTime(),
        count: getProblems(now, { withNotices: false }).then(
            ({ items, unread }) => items.filter((i) => now.getTime() - i.failedAt.getTime() > DAY_MS).length + unread.length,
        ),
    };
    entry.count.catch(() => {
        if (cachedCount === entry) cachedCount = null;
    });
    cachedCount = entry;
    return entry.count;
}

/** A job whose latest run reported failures; a late job is listed as late instead. */
export const failingJob = (j: CronJobStatus): j is CronJobStatus & { lastError: string; lastErrorAt: Date } =>
    Boolean(j.lastError && j.lastErrorAt) && !j.stale;

/**
 * When each job that has never completed a run first ran, the earliest it is known to have been due, so it counts
 * as late from then. None when the run log can't be read.
 */
async function firstRunOfNeverCompleted(jobs: CronJobStatus[]): Promise<Date[]> {
    const names = jobs.filter((j) => j.lastSuccessAt === null).map((j) => j.job);
    if (names.length === 0) return [];
    try {
        const rows = await prisma.cronRunLog.groupBy({ by: ["job"], where: { job: { in: names } }, _min: { startedAt: true } });
        return rows.flatMap((r) => (r._min.startedAt ? [r._min.startedAt] : []));
    } catch (err) {
        logger.error("[problems] could not read when the never-completed jobs first ran:", err);
        return [];
    }
}

/** The QuickBooks posting warnings in force, whichever of the nightly and posting runs went first; none when they can't be read. */
async function quickBooksPostingLines(): Promise<string[]> {
    try {
        return (await currentPostingWarnings()).map((w) => `QuickBooks posting: ${w.text}`);
    } catch (err) {
        logger.error("[problems] could not read the QuickBooks posting warnings:", err);
        return [];
    }
}

/** Checks the QuickBooks and receipt-mailbox sign-ins, each check recording its outcome on the list. Never throws. */
async function checkSignIns(): Promise<void> {
    try {
        const [{ checkQuickBooksSignIn }, { getReceiptMailboxHealth }] = await Promise.all([import("@/lib/quickbooks/health"), import("@/lib/receipt/mailboxHealth")]);
        await Promise.all([checkQuickBooksSignIn(), getReceiptMailboxHealth()]);
    } catch (err) {
        logger.error("[problems] could not check the QuickBooks and receipt mailbox sign-ins:", err);
    }
}

/** A line of the calling run's own for the daily email; `board` sends the Board copy that night. */
export type TonightLine = { text: string; board?: boolean };

/**
 * The daily email: while anything has been stuck more than a day, an alert is listed, a job has not run on time or its
 * latest run reported failures, or a library has a line of its own, the sysadmin list gets the list; the Board list gets a copy once anything has been stuck
 * or alerted more than two weeks, or a job late that long. Ids, steps, dates and the alerts' count lines only. An unset list sends nothing. Never throws.
 * `tonight` is the calling run's own failures, which its run record does not hold yet; a `board` line copies the Board
 * that night. `runStartedAt` is when
 * the calling run started, where the failed-email count ends. The sign-ins are checked here first, and never when the list is
 * read, so the nav's count calls no token refresher.
 *
 * ponytail: it sends on every nightly run, so a same-night rerun of the nightly job sends it twice.
 */
export async function sendProblemsDigest(now = new Date(), tonight: TonightLine[] = [], runStartedAt = now): Promise<void> {
    try {
        await checkSignIns();
        const previousStart = await previousNightlyStart(runStartedAt).catch((err: unknown) => {
            logger.error("[problems] could not read the previous nightly run; counting failed emails over the last day:", err);
            return null;
        });
        // A finished run's email already went tonight; a second run that night sends one only for lines of its own.
        if (previousStart && runStartedAt.getTime() - previousStart.getTime() < SAME_NIGHT_MS && tonight.length === 0) return;
        const windowStart = previousStart && await previousNightStart(previousStart).catch((err: unknown) => {
            logger.error("[problems] could not read the previous night's first run; counting failed emails from its last:", err);
            return previousStart;
        });
        const emailWindow: EmailWindow = windowStart
            ? { from: windowStart, to: runStartedAt, label: "since the last daily email" }
            : lastDay(runStartedAt);
        const [{ items, unread, notices }, jobs, quickBooks, timeZone] = await Promise.all([
            getProblems(now, { emailWindow, acknowledgedSince: runStartedAt }),
            getCronJobStatuses(),
            quickBooksPostingLines(),
            resolveDisplayTimezone(),
        ]);
        const age = (at: Date) => now.getTime() - at.getTime();
        const alerts = items.filter((i) => i.alert);
        const stuck = items.filter((i) => !i.alert && age(i.failedAt) > DAY_MS);
        const stale = jobs.filter((j) => j.stale);
        const failing = jobs.filter(failingJob);
        const neverCompleted = await firstRunOfNeverCompleted(jobs);
        if (alerts.length === 0 && stuck.length === 0 && stale.length === 0 && failing.length === 0 && unread.length === 0 && notices.length === 0 && tonight.length === 0 && quickBooks.length === 0) return;

        const when = (at: Date) => formatDateTime(at, { timeZone, dateStyle: "medium", timeStyle: "short" });
        const lines = [
            ...tonight.map((t) => t.text),
            ...quickBooks,
            ...alerts.map((i) => i.detail ?? `${i.library}, ${i.step}: ${i.id}, raised ${when(i.failedAt)}`),
            ...stuck.map((i) => `${i.library}, ${i.step}: ${i.id}, stuck since ${when(i.failedAt)}`),
            ...stale.map((j) => `Scheduled job ${j.job}: ${j.lastSuccessAt ? `last ran ${when(j.lastSuccessAt)}` : "has never run"}`),
            ...failing.map((j) => `Scheduled job ${j.job}: last run reported failures, ${when(j.lastErrorAt)}`),
            ...unread.map(unreadLine),
            ...notices.map((n) => n.text),
        ];
        const ctx = { count: String(lines.length), items: lines.join("\n"), actionLink: `${config.baseUrl()}/system-status/health` };

        const forBoard =
            tonight.some((t) => t.board) ||
            [...alerts, ...stuck].some((i) => age(i.failedAt) > BOARD_AFTER_MS) ||
            stale.some((j) => j.lastSuccessAt && age(j.lastSuccessAt) > BOARD_AFTER_MS) ||
            neverCompleted.some((firstRanAt) => age(firstRanAt) > BOARD_AFTER_MS);
        await emailList("sysadmin", "ops.problemsDigest", ctx);
        if (forBoard) await emailList("board", "ops.problemsDigest", ctx);
    } catch (err) {
        logger.error("[problems] daily email failed:", err);
    }
}
