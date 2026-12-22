import { Prisma } from "@/generated/prisma/client";
import prisma from "@/lib/prisma";
import { config } from "@/lib/config";
import { sendTemplated } from "@/lib/email-templates/send";
import { logIntegrationError } from "@/lib/logger";

/** Sends of one event's email, a first try and one automatic retry as for every email, before the runs give up and list it on Problems. */
export const POST_EVENT_EMAIL_MAX_ATTEMPTS = 2;

/** The attempts value of an event whose tries ended with a note. From the cap up to here, an unclaimed event still needs its note. */
export const POST_EVENT_EMAIL_ENDED = 5;

/** A claim this old belongs to a run that died mid-send; its tries end with a note, never a resend, since the email may have gone. */
const CLAIM_STALE_AFTER_MS = 15 * 60_000;

/** Who a post-event email goes to. */
type Recipient = { email: string | null; emailUndeliverableAt: Date | null };

interface ProcessPostEventEmailsOptions {
    /**
     * If true, bypasses the 1-hour wait period and processes any events that have already ended.
     * Useful for facility close or nightly cron where we want to forcefully wrap up the day.
     */
    forceImmediate?: boolean;
    /**
     * Number of emails to process in a single database batch query.
     */
    batchSize?: number;
}

/**
 * Ends the tries of an event's email and notes it on Link Status in one transaction, where
 * `where` still matches. `where` must stop matching once the tries have ended, so only the run
 * whose write lands writes a note.
 */
async function giveUp(
    event: { id: number; name: string },
    where: Prisma.EventWhereInput,
    why: string,
) {
    await prisma.$transaction(async (tx) => {
        const cleared = await tx.event.updateMany({
            where,
            data: { postEventEmailAttempts: POST_EVENT_EMAIL_ENDED, postEventEmailClaimedAt: null },
        });
        if (cleared.count !== 1) return;
        await tx.integrationErrorLog.create({
            data: {
                source: "post-event-email",
                message: `Post-event email for "${event.name}" (event ${event.id}) ${why}; no more attempts. Remind the program lead to confirm attendance.`,
                context: { eventId: event.id },
            },
        });
    });
}

/**
 * Sweeps the database for finished events that haven't had their confirmation emails sent
 * to the program lead. By default, it waits 1 hour after the event ends to ensure all
 * attendance data has settled. A send that fails below the attempt cap counts in `failed`. A run that fails is logged
 * as a failed email on System Status > Link Status, and rejects.
 */
export async function processPostEventEmails(options: ProcessPostEventEmailsOptions = {}) {
    try {
        return await sweepPostEventEmails(options);
    } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        await logIntegrationError("post-event-email", `Post-event emails stopped before they were all sent: ${reason}`);
        throw err;
    }
}

async function sweepPostEventEmails(options: ProcessPostEventEmailsOptions) {
    const { forceImmediate = false, batchSize = 50 } = options;
    const now = new Date();
    
    // Determine the cutoff time based on the forceImmediate flag
    const cutoffTime = forceImmediate ? now : new Date(now.getTime() - 1 * 60 * 60 * 1000);

    let emailsSent = 0;
    let failed = 0;
    let processedEventsCount = 0;
    let cursorId: number | undefined = undefined;

    while (true) {
        // Find events that have ended before the cutoff, haven't had an email sent yet, and attendance is not confirmed.
        const whereClause: Prisma.EventWhereInput = {
            endAt: { lte: cutoffTime },
            postEventEmailSent: false,
            postEventEmailAttempts: { lt: POST_EVENT_EMAIL_MAX_ATTEMPTS },
            attendanceConfirmedAt: null,
            programId: { not: null },
            ...(cursorId ? { id: { gt: cursorId } } : {})
        };

        const finishedEvents = await prisma.event.findMany({
            where: whereClause,
            include: {
                program: true,
                _count: {
                    select: {
                        rsvps: { where: { status: 'ATTENDING' } },
                        visits: { where: { deletedAt: null } },
                    },
                },
            },
            take: batchSize,
            orderBy: { id: 'asc' }
        });

        if (finishedEvents.length === 0) {
            break;
        }

        // Extract unique lead mentor IDs
        const leadMentorIds = Array.from(new Set(
            finishedEvents
                .map(event => event.program?.leadMentorId)
                .filter((id): id is number => id !== undefined)
        ));

        // Batch fetch all lead mentors at once
        const leadMentorsMap = new Map<number, Recipient>();
        if (leadMentorIds.length > 0) {
            const leadMentors = await prisma.person.findMany({
                where: {
                    id: { in: leadMentorIds },
                },
                select: {
                    id: true,
                    email: true,
                    emailUndeliverableAt: true,
                }
            });
            for (const lead of leadMentors) {
                leadMentorsMap.set(lead.id, lead);
            }
        }

        for (const event of finishedEvents) {
            processedEventsCount++;
            const program = event.program;
            if (!program) continue;

            const recipient = leadMentorsMap.get(program.leadMentorId);
            // System Status lists the flagged address; the email goes once it is corrected or cleared.
            if (recipient?.emailUndeliverableAt) continue;

            // Overlapping runs (the crons and facility close) read the same unsent
            // event; only the run whose conditional write lands may send it. The claim
            // rechecks confirmation, which may have landed after the read.
            const claimedAt = new Date();
            const claim = await prisma.event.updateMany({
                where: {
                    id: event.id,
                    postEventEmailSent: false,
                    postEventEmailAttempts: { lt: POST_EVENT_EMAIL_MAX_ATTEMPTS },
                    attendanceConfirmedAt: null,
                    postEventEmailClaimedAt: null,
                },
                data: { postEventEmailClaimedAt: claimedAt },
            });
            if (claim.count !== 1) continue;

            const baseUrl = config.baseUrl();
            const eventLink = `${baseUrl}/program-ops/sessions/${event.id}`;

            // A leader with no address on file counts as a failed try, so the Board hears of it at the cap.
            const success = !!recipient?.email && await sendTemplated("event.postEvent", recipient.email, {
                eventName: event.name,
                rsvpCount: String(event._count.rsvps),
                checkinCount: String(event._count.visits),
                actionLink: eventLink,
            });

            if (success) {
                await prisma.event.update({
                    where: { id: event.id },
                    data: { postEventEmailSent: true, postEventEmailClaimedAt: null }
                });
                emailsSent++;
                continue;
            }

            const mine = { id: event.id, postEventEmailClaimedAt: claimedAt };
            // Below the cap: release the claim so the next run retries.
            const released = await prisma.event.updateMany({
                where: { ...mine, postEventEmailAttempts: { lt: POST_EVENT_EMAIL_MAX_ATTEMPTS - 1 } },
                data: { postEventEmailClaimedAt: null, postEventEmailAttempts: { increment: 1 } },
            });
            // At the cap the give-up note is the failure's Problems item, so only a release below it counts.
            if (released.count === 0) await giveUp(event, mine, `failed ${POST_EVENT_EMAIL_MAX_ATTEMPTS} times`);
            else failed++;
        }

        // Update cursor to the last fetched event ID
        cursorId = finishedEvents[finishedEvents.length - 1].id;
    }

    // Neither gets another send, and neither has a note yet: a stale claim, which is a try that died
    // mid-send, and an unclaimed event at the cap, released by a server with a higher cap.
    const stranded = await prisma.event.findMany({
        where: {
            postEventEmailSent: false,
            attendanceConfirmedAt: null,
            OR: [
                { postEventEmailClaimedAt: { lt: new Date(now.getTime() - CLAIM_STALE_AFTER_MS) } },
                {
                    postEventEmailClaimedAt: null,
                    postEventEmailAttempts: { gte: POST_EVENT_EMAIL_MAX_ATTEMPTS, lt: POST_EVENT_EMAIL_ENDED },
                },
            ],
        },
        select: { id: true, name: true, postEventEmailClaimedAt: true, postEventEmailAttempts: true },
    });
    for (const event of stranded) {
        await giveUp(
            event,
            { id: event.id, postEventEmailClaimedAt: event.postEventEmailClaimedAt, postEventEmailAttempts: event.postEventEmailAttempts },
            event.postEventEmailClaimedAt
                ? "had a try that did not finish and may have sent"
                : `failed ${event.postEventEmailAttempts} times`,
        );
    }

    return { processedEvents: processedEventsCount, emailsSent, failed };
}
