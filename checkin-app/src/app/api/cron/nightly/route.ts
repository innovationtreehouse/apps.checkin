import { NextResponse } from "next/server";
import { logger, purgeOldIntegrationErrors } from "@/lib/logger";
import { withCron } from "@/lib/cronAuth";
import prisma from "@/lib/prisma";
import { processPostEventEmails } from "@/lib/postEventEmails";
import { processVisitCheckout } from "@/lib/attendanceTransitions";
import { type DepartureChange, executePendingCloses, logCloseDepartures } from "@/lib/attendance/close";
import { LIVE_KEYHOLDER, LIVE_VISIT } from "@/lib/visit/filters";
import { runPersonAgreementSweep } from "@/lib/membership/personAgreementTriggers";
import { checkAgreementFiles } from "@/lib/membership/agreementFileCheck";
import { systemActor } from "@/lib/auditActor";
import { invalidateAttendanceCache } from "@/lib/getFullAttendance";
import { lockFacility } from "@/lib/facilityLock";
import { duringNightlyRun } from "@/lib/attendance/nightlyClose";
import { firstScheduledCloseAfter, nightlySchedule } from "@/lib/attendance/nightlySchedule";
import { sendProblemsDigest, type TonightLine } from "@/lib/problems";
import { unsignedRequestLines } from "@/lib/membership/signingExpiry";
import { sendBoardMonthlyReport } from "@/lib/attendance/boardMonthlyReport";
import { retryDueEmails, sweepEmailOutbox } from "@/lib/emailOutbox";
import { traceOnCommit } from "@/lib/specTrace";
import { reportTo } from "@/lib/finishRun";
import { kindOf } from "@checkin/component-kit";
import { orgToday } from "@/lib/appSettings";
import { SAME_NIGHT_MS } from "@/lib/visitTimes";
import {
    releaseExpiredReservations,
    remindOngoingWithoutNextRun,
    sendReservationReminders,
    sendReservationSummaries,
} from "@/lib/programs/reservationSweep";

/** How long system metrics are kept: the window System Status → Health shows. */
const METRIC_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** The reservation steps in order; one that throws is counted and the rest still run. */
async function runReservationSteps(now: Date) {
    const today = await orgToday(now);
    const steps = {
        summaries: () => sendReservationSummaries(),
        reminders: () => sendReservationReminders(today),
        released: () => releaseExpiredReservations(today),
        ongoingReminders: () => remindOngoingWithoutNextRun(today, now),
    };
    const results: Record<string, unknown> = {};
    let failed = 0;
    for (const [name, step] of Object.entries(steps)) {
        try {
            const result = await step();
            failed += result.failed;
            results[name] = result;
        } catch (err) {
            failed += 1;
            logger.error(`Nightly cron: the reservation ${name} step failed:`, err);
        }
    }
    return { ...results, failed };
}

export const GET = withCron(() => duringNightlyRun(async () => {
    const runStartedAt = new Date();
    // Lines for tonight's Problems email: failed checkouts.
    const tonight: TonightLine[] = [];
    try {
        // A keyholder's recorded close whose sweep never ran departs people at
        // the keyholder's time, so it runs before this sweep departs them.
        await executePendingCloses();

        // 1. Find all users who are currently checked in (abandoned visits), and
        // record the sweep: a facility close with no person behind it. Recorded
        // every night, even with nobody open, because this row is what fences a
        // scan from before it that arrives later. The facility lock makes the read
        // and the close one step against a check-in: an arrival that commits
        // before it is read and swept, and one after it sees this close
        // (fenceReplayedArrival).
        const { now, abandonedVisits, closeOf } = await prisma.$transaction(async (tx) => {
            await lockFacility(tx);
            const now = new Date();
            const sweptTonight = await tx.facilityClose.findFirst({
                where: { via: "NIGHTLY_SWEEP", closedAt: { gt: new Date(now.getTime() - SAME_NIGHT_MS) } },
                orderBy: { closedAt: "desc" },
                select: { id: true, closedAt: true },
            });
            // A tombstoned open visit is not abandoned — it's deleted; closing it
            // would rewrite a record the member chose to erase.
            const abandonedVisits = await tx.visit.findMany({
                where: {
                    departedAt: null,
                    ...LIVE_VISIT
                },
                include: {
                    person: true
                }
            });
            // A second run the same night finishes tonight's close for visits from
            // before it; only an arrival after that close needs a close of its own.
            const beforeTonight = (visit: { arrivedAt: Date }) => sweptTonight !== null && visit.arrivedAt <= sweptTonight.closedAt;
            const close = sweptTonight && abandonedVisits.every(beforeTonight) ? sweptTonight : await tx.facilityClose.create({
                data: { closedAt: now, closedById: null, via: "NIGHTLY_SWEEP" },
                select: { id: true, closedAt: true },
            });
            const closeOf = (visit: { arrivedAt: Date }) => sweptTonight && beforeTonight(visit) ? sweptTonight : close;
            return { now, abandonedVisits, closeOf };
        }, { maxWait: 5_000, timeout: 15_000 });

        let failed = 0;
        const forceClosed: typeof abandonedVisits = [];
        const stillOpen: typeof abandonedVisits = [];
        let abandonedKeyholders = 0;

        if (abandonedVisits.length > 0) {
            const schedule = nightlySchedule();
            // One bad checkout must not abort the rest, so each visit's checkout and
            // its departure logs commit together, alone. Each takes the person lock
            // then the facility lock (the order every check-in path uses), so a
            // racing departure or close is serialized, not overwritten. Sequential:
            // concurrent transactions would only queue on the facility lock.
            for (const visit of abandonedVisits) {
                const { id: closeId, closedAt } = closeOf(visit);
                // AUTO_CLOSE: stamped at the first scheduled close after arrival, or at
                // its close's time with no schedule, so the member's real leave may be
                // hours earlier. Correcting one of these is expected by construction
                // and never flags (lib/visit/significance.ts).
                const departAt = schedule
                    ? new Date(Math.min(closedAt.getTime(), firstScheduledCloseAfter(visit.arrivedAt, schedule).getTime()))
                    : closedAt;
                try {
                    const segments = await traceOnCommit(() => prisma.$transaction(async (tx) => {
                        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${visit.personId})`;
                        await lockFacility(tx);
                        // Empty: someone else departed the visit first, so this close set nothing.
                        const segments = await processVisitCheckout(visit.id, departAt, tx, "AUTO_CLOSE", closeId);
                        // A visit split across events departs as several rows; each is logged.
                        const departures: DepartureChange[] = segments.flatMap((seg) => seg.departedAt && seg.departedVia ? [{
                            id: seg.id,
                            previousVisitId: visit.id,
                            personId: visit.personId,
                            oldDepartedAt: visit.departedAt,
                            oldDepartedVia: visit.departedVia,
                            departedAt: seg.departedAt,
                            departedVia: seg.departedVia,
                        }] : []);
                        await logCloseDepartures(tx, closeId, systemActor("cron:nightly"), departures, "NIGHTLY_SWEEP");
                        return segments;
                    }, { maxWait: 5_000, timeout: 15_000 }));
                    if (segments.length > 0) forceClosed.push(visit);
                } catch (err) {
                    failed += 1;
                    stillOpen.push(visit);
                    logger.error(`Failed to check out visit ${visit.id} (person ${visit.personId}):`, err);
                    const detail = `visit ${visit.id}, person ${visit.personId}`;
                    reportTo("attendance")({ lane: "nightly-close", kind: kindOf(err), detail });
                    // It stays open until the next run departs it.
                    tonight.push({ text: `Nightly close could not check out ${detail}; it stays open until the next run` });
                }
            }
            // After every per-visit transaction commits: the checkout's own
            // invalidation runs inside the transaction, so a concurrent read
            // could refill the cache from the still-open rows.
            invalidateAttendanceCache();

            // Every visit the sweep closed is a missed badge-out, recorded in the
            // SYSTEM_NOTIFY audit row. That row also names each keyholder still in,
            // for the Board's monthly report, even when their own checkout failed,
            // but not when someone else departed the visit before the sweep took the
            // lock. The flag alone is not authority: only those the shared keyholder
            // filter keeps are named.
            const nameOf = (v: (typeof abandonedVisits)[number]) => v.person.name || v.person.email;
            const flagged = [...forceClosed, ...stillOpen].filter(v => v.person.isKeyholder);
            const liveIds = new Set(flagged.length === 0 ? [] : (await prisma.person.findMany({
                where: { id: { in: flagged.map(v => v.personId) }, ...LIVE_KEYHOLDER },
                select: { id: true },
            })).map(p => p.id));
            const keyholders = flagged.filter(v => liveIds.has(v.personId));
            abandonedKeyholders = keyholders.length;
            const keyholderNames = keyholders.map(nameOf).join(', ');
            const closedNames = forceClosed.map(nameOf).join(', ');

            if (closedNames || keyholderNames) {
                const message = `Auto-closed facility at midnight. Force-closed visits: ${closedNames || 'none'}.`
                    + (keyholderNames ? ` Abandoned keyholders: ${keyholderNames}.` : '');

                await prisma.auditLog.create({
                    data: {
                        ...systemActor("cron:nightly"),
                        action: 'CREATE',
                        tableName: 'SYSTEM_NOTIFY',
                        affectedEntityId: 0,
                        newData: { message, keyholderVisitIds: keyholders.map(v => v.id) }
                    }
                });
            }
        }

        // 2. Process all pending post-event emails immediately, regardless of 1-hour delay
        const emailResult = await processPostEventEmails({ forceImmediate: true });
        failed += emailResult.failed;

        // 3. Delete DoB for everyone aged 26 or over. No
        // age-gated program can target anyone over 25 (MAX_PROGRAM_AGE), so a DoB for
        // a 26+ person is dead weight on our most-sensitive field. Strip it and set the
        // declared-adult flag so age gates / search / UI still see them as an adult.
        // Runs nightly to catch members as they age in. Raw SQL so age is judged in the DB,
        // as of the organization's day, sent as text so the session's zone cannot shift it.
        const today = (await orgToday(now)).toISOString().slice(0, 10);
        const purgedPeople = await prisma.$transaction(async (tx) => {
            const purged = await tx.$queryRaw<{ id: number }[]>`
                UPDATE "Person"
                SET "dateOfBirth" = NULL, "isDeclaredAdult" = true
                WHERE "dateOfBirth" IS NOT NULL
                  AND "dateOfBirth" <= (${today}::date - INTERVAL '26 years')
                RETURNING "id"`;
            // The row records that a date of birth was removed, never the date
            // itself: retention forbids keeping it past 25, and an audit row
            // outlives the Person field it would be copied from.
            await tx.auditLog.createMany({
                data: purged.map(({ id }) => ({
                    ...systemActor("cron:nightly"),
                    action: 'DELETE' as const,
                    tableName: 'Person',
                    affectedEntityId: id,
                    newData: { field: 'dateOfBirth', reason: 'aged_out_over_25' }
                }))
            });
            return purged;
        }, { maxWait: 5_000, timeout: 15_000 });
        const adultDobPurged = purgedPeople.length;
        if (adultDobPurged > 0) {
            logger.info(`Nightly cron: purged DoB for ${adultDobPurged} member(s) now over 25 (#1165).`);
        }

        // 4. Close individual membership agreements whose year ended unsigned, then open
        // them for adult non-leads who take part, in a member household, for its latest
        // paid year. Runs nightly rather than at the membership-year boundary because an
        // annual pass misses everyone who starts qualifying after it fires. Idempotent —
        // one per person per year.
        const personAgreements = await runPersonAgreementSweep(now);
        failed += personAgreements.failed + personAgreements.closeFailed;
        if (personAgreements.closedAtYearEnd > 0) {
            logger.info(`Nightly cron: closed ${personAgreements.closedAtYearEnd} unsigned individual membership agreement(s) at their year's end.`);
        }
        if (personAgreements.opened > 0) {
            logger.info(`Nightly cron: opened ${personAgreements.opened} individual membership agreement(s).`);
        }

        // 5. Program reservations. The summary of the day's changes goes out before the
        // release, so a family hears what was reserved before it hears what was released.
        const reservations = await runReservationSteps(now);
        failed += reservations.failed;

        // 6. Mark outbox sends with no answer as unconfirmed, retry first sends that failed for a network reason once, and send rows no after-commit send took.
        // Before the daily Problems email, so it lists what this leaves stuck.
        let emailOutbox: Awaited<ReturnType<typeof sweepEmailOutbox>> | null = null;
        try {
            emailOutbox = await sweepEmailOutbox();
        } catch (err) {
            failed += 1;
            logger.error("Nightly cron: the email outbox sweep failed:", err);
        }

        // 7. Compare every adopted agreement file with its fingerprint. A failing file is a
        // Problems notice, not a failed run; a check that can't run at all is.
        let agreementFiles: Awaited<ReturnType<typeof checkAgreementFiles>> | null = null;
        try {
            agreementFiles = await checkAgreementFiles();
        } catch (err) {
            failed += 1;
            logger.error("Nightly cron: the agreement file check could not run:", err);
        }

        // 8. Tell the Board of each agreement request that crossed its expiry unsigned since the last completed
        // nightly run. A failure fails the run, so the next run's window covers tonight.
        let unsignedRequests: number;
        try {
            const lines = await unsignedRequestLines(runStartedAt);
            tonight.push(...lines);
            unsignedRequests = lines.length;
        } catch (err) {
            tonight.push({ text: "Nightly run could not list agreement requests that went unsigned past their expiry; the next run lists them" });
            throw err;
        }

        // 9. The Board's supervision report for the month just ended, written the first night its outbox row is missing.
        let boardMonthlyReport: Awaited<ReturnType<typeof sendBoardMonthlyReport>> = null;
        try {
            boardMonthlyReport = await sendBoardMonthlyReport(now);
        } catch (err) {
            failed += 1;
            logger.error("Nightly cron: the Board's monthly supervision report could not be written:", err);
        }

        // 10. Delete system metrics past their retention.
        try {
            await prisma.systemMetricLog.deleteMany({ where: { timestamp: { lt: new Date(now.getTime() - METRIC_RETENTION_MS) } } });
        } catch (err) {
            failed += 1;
            logger.error("Nightly cron: old system metrics could not be deleted:", err);
        }

        // 11. Delete Link Status errors past their retention.
        try {
            await purgeOldIntegrationErrors(now);
        } catch (err) {
            failed += 1;
            logger.error("Nightly cron: old integration errors could not be deleted:", err);
        }

        return NextResponse.json({
            success: true,
            // Checkouts and agreement opens this run swallowed. withCron reads it and records the run
            // as completed-but-unclean when non-zero — a swept-nothing sweep is not
            // a green sweep, and is also not a sweep that failed to run.
            failed,
            facilityClose: {
                checkedOutCount: forceClosed.length,
                abandonedKeyholders
            },
            postEvents: emailResult,
            adultDobPurged,
            personAgreements,
            reservations,
            emailOutbox,
            agreementFiles,
            unsignedRequests,
            boardMonthlyReport
        });
    } finally {
        // The daily Problems email goes out even when a step above throws, after tonight's automatic email retries.
        await retryDueEmails();
        await sendProblemsDigest(new Date(), tonight, runStartedAt);
    }
}));
