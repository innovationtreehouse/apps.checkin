import { Prisma } from "@/generated/prisma/client";
import prisma from "@/lib/prisma";
import { config } from "@/lib/config";
import { sendTemplated } from "@/lib/email-templates/send";
import { logIntegrationError, logger } from "@/lib/logger";

/** Failed sends of one event's email before the runs give up and tell the Board. */
export const POST_EVENT_EMAIL_MAX_ATTEMPTS = 5;

/** A claim this old belongs to a run that died mid-send; it stays claimed, since the email may have gone. */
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

/** The closing sentence of a Link Status note for an email that was tried. */
const REMIND_LEAD = "Remind the program lead to confirm attendance.";

/**
 * A no-recipient note for an event that ended longer ago than this is written already resolved:
 * it records the event without counting on the Problems page, so old events never shown there
 * do not flood it.
 */
const NO_RECIPIENT_COUNTS_FOR_MS = 7 * 24 * 60 * 60_000;

/**
 * Ends the tries of an event's email and notes it on Link Status in one transaction, where
 * `where` still matches. A claim still set at the cap means no note yet, so only the run whose
 * write lands writes one. `resolved` writes the note already marked resolved, its `resolvedAt`
 * equal to its `timestamp`, which keeps it out of the daily Problems email's count.
 */
async function giveUp(
    event: { id: number; name: string },
    where: Prisma.EventWhereInput,
    why: string,
    { data = {}, closing = REMIND_LEAD, resolved = false }: { data?: Prisma.EventUpdateManyMutationInput; closing?: string; resolved?: boolean } = {},
) {
    await prisma.$transaction(async (tx) => {
        const cleared = await tx.event.updateMany({ where, data: { ...data, postEventEmailClaimedAt: null } });
        if (cleared.count !== 1) return;
        const writtenAt = new Date();
        await tx.integrationErrorLog.create({
            data: {
                source: "post-event-email",
                message: `Post-event email for "${event.name}" (event ${event.id}) ${why}; no more attempts. ${closing}`,
                context: { eventId: event.id },
                ...(resolved && { timestamp: writtenAt, resolvedAt: writtenAt }),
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
                program: {
                    include: {
                        volunteers: {
                            where: { isCore: true },
                            include: { person: true }
                        }
                    }
                },
                rsvps: true,
                visits: { where: { deletedAt: null } }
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
                .filter((id): id is number => id !== null && id !== undefined)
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

            const leadMentorId = program.leadMentorId;
            // With no lead, the first core volunteer.
            const recipient = leadMentorId ? leadMentorsMap.get(leadMentorId) : program.volunteers[0]?.person;
            const recipientEmail = recipient?.email;

            if (!recipientEmail) {
                await giveUp(
                    event,
                    { id: event.id, postEventEmailSent: false, attendanceConfirmedAt: null, postEventEmailClaimedAt: null, postEventEmailAttempts: { lt: POST_EVENT_EMAIL_MAX_ATTEMPTS } },
                    "was not sent: the program has no lead or core volunteer with an email address",
                    {
                        data: { postEventEmailAttempts: POST_EVENT_EMAIL_MAX_ATTEMPTS },
                        closing: "Give the program a lead or core volunteer with an email address.",
                        resolved: event.endAt.getTime() < now.getTime() - NO_RECIPIENT_COUNTS_FOR_MS,
                    },
                );
                continue;
            }
            // System Status lists the flagged address; the email goes once it is corrected or cleared.
            if (recipient?.emailUndeliverableAt) continue;

            const attendingRsvps = event.rsvps.filter(r => r.status === 'ATTENDING').length;
            const actualVisits = event.visits.length;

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
            if (claim.count !== 1) {
                const heldSince = event.postEventEmailClaimedAt;
                if (heldSince && heldSince.getTime() < claimedAt.getTime() - CLAIM_STALE_AFTER_MS) {
                    logger.warn(`Post-event email for event ${event.id} has been claimed since ${heldSince.toISOString()}; the try did not finish and may have sent, so it is not retried.`);
                }
                continue;
            }

            const baseUrl = config.baseUrl();
            const eventLink = `${baseUrl}/program-ops/sessions/${event.id}`;

            const success = await sendTemplated("event.postEvent", recipientEmail, {
                eventName: event.name,
                rsvpCount: String(attendingRsvps),
                checkinCount: String(actualVisits),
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

            const counted = { postEventEmailAttempts: { increment: 1 } };
            const mine = { id: event.id, postEventEmailClaimedAt: claimedAt };
            // Below the cap: release the claim so the next run retries.
            const released = await prisma.event.updateMany({
                where: { ...mine, postEventEmailAttempts: { lt: POST_EVENT_EMAIL_MAX_ATTEMPTS - 1 } },
                data: { postEventEmailClaimedAt: null, ...counted },
            });
            // At the cap the give-up note is the failure's Problems item, so only a release below it counts.
            if (released.count === 0) await giveUp(event, mine, `failed ${POST_EVENT_EMAIL_MAX_ATTEMPTS} times`, { data: counted });
            else failed++;
        }

        // Update cursor to the last fetched event ID
        cursorId = finishedEvents[finishedEvents.length - 1].id;
    }

    // An event still claimed at the cap has no Board note yet.
    const stranded = await prisma.event.findMany({
        where: {
            postEventEmailSent: false,
            postEventEmailAttempts: { gte: POST_EVENT_EMAIL_MAX_ATTEMPTS },
            attendanceConfirmedAt: null,
            postEventEmailClaimedAt: { lt: new Date(now.getTime() - CLAIM_STALE_AFTER_MS) },
        },
        select: { id: true, name: true, postEventEmailClaimedAt: true },
    });
    for (const event of stranded) {
        await giveUp(
            event,
            { id: event.id, postEventEmailClaimedAt: event.postEventEmailClaimedAt },
            `reached ${POST_EVENT_EMAIL_MAX_ATTEMPTS} attempts; the last attempt did not finish, and the email may have sent`,
        );
    }

    return { processedEvents: processedEventsCount, emailsSent, failed };
}
