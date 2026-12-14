import prisma from "@/lib/prisma";
import { Prisma } from "@/generated/prisma/client";
import { type DbClient, type TxClient, withTx } from "@/lib/db-client";
import { MAX_VISIT_MS } from "@/lib/visitTimes";
import { LIVE_VISIT } from "@/lib/visit/filters";
import { ENROLLED_PARTICIPANT } from "@/lib/person/filters";
import { invalidateAttendanceCache } from "@/lib/getFullAttendance";
import { specTrace } from "@/lib/specTrace";

/**
 * Finds all program IDs that a participant is associated with
 * (as enrolled participant, volunteer, or lead mentor).
 * Uses Promise.all for parallel queries.
 */
async function getRelevantProgramIds(participantId: number, db: DbClient = prisma): Promise<number[]> {
    const [participantPrograms, volunteerPrograms, leadPrograms] = await Promise.all([
        db.programParticipant.findMany({
            where: { personId: participantId, ...ENROLLED_PARTICIPANT },
            select: { programId: true }
        }),
        db.programVolunteer.findMany({
            where: { personId: participantId },
            select: { programId: true }
        }),
        db.program.findMany({
            where: { leadMentorId: participantId },
            select: { id: true }
        }),
    ]);

    return [
        ...participantPrograms.map(p => p.programId),
        ...volunteerPrograms.map(v => v.programId),
        ...leadPrograms.map(p => p.id)
    ];
}

/**
 * Finds the most relevant event for a participant at a given time.
 * Logic:
 * 1. Checks what programs the participant is enrolled in (or volunteering for).
 * 2. Looks for an event in those programs that is currently ongoing or starting within 4 hours.
 */
export async function findAssociatedEventAt(participantId: number, targetTime: Date, db: DbClient = prisma): Promise<number | null> {
    // A target event can be one that is currently ongoing OR starting within 4 hours of targetTime
    const timePlus4Hours = new Date(targetTime.getTime() + 4 * 60 * 60 * 1000);

    const relevantProgramIds = await getRelevantProgramIds(participantId, db);

    if (relevantProgramIds.length === 0) {
        return null;
    }

    // Find the soonest matching event in these programs
    const matchingEvent = await db.event.findFirst({
        where: {
            programId: { in: relevantProgramIds },
            // Event must either overlap with targetTime, or start within 4 hours of targetTime
            OR: [
                // Ongoing: startAt <= targetTime <= endAt
                {
                    startAt: { lte: targetTime },
                    endAt: { gte: targetTime }
                },
                // Upcoming: targetTime < startAt <= targetTime + 4h
                {
                    startAt: {
                        gt: targetTime,
                        lte: timePlus4Hours
                    }
                }
            ]
        },
        orderBy: { startAt: 'asc' }
    });

    return matchingEvent ? matchingEvent.id : null;
}

/**
 * Processes a checkout. It takes an open visit and a checkout time, and creates multiple
 * visits if the user was enrolled in back-to-back events during their stay.
 *
 * The departure is capped at `arrivedAt + MAX_VISIT_MS`. A caller that took a
 * typed time has already rejected anything longer, so the cap only ever bites
 * on a stamped-now close — where the alternative is a record no human path
 * would have been allowed to write. A departure at or before arrival is raised
 * to the arrival: the visit closes with zero length and is never deleted.
 *
 * It returns the final list of visits spanning their arrival to departure.
 */
export async function processVisitCheckout(
    visitId: number,
    checkoutTime: Date,
    db: DbClient = prisma,
    source: "SCANNER" | "TYPED" | "AUTO_CLOSE",
    /** The facility close this departure belongs to, when one sets it. */
    facilityCloseId: number | null = null,
) {
    const originalVisit = await db.visit.findUnique({
        where: { id: visitId }
    });

    if (!originalVisit || originalVisit.departedAt || originalVisit.deletedAt) {
        return []; // Already checked out, tombstoned, or doesn't exist
    }

    // Chunks recreated below are all segments of one physical visit: they keep
    // the original arrival's source and take `source` as their departure channel.
    const { personId: participantId, arrivedAt, arrivedVia, arrivedLive } = originalVisit;

    // Cap the whole span, before the event lookup, so every chunk boundary below
    // derives from the capped departure and the segments still sum to one visit.
    // A visit never departs before it arrived: a checkout at or before arrival
    // records a zero-length visit on the original row rather than chunking it away.
    const departure = new Date(Math.max(
        arrivedAt.getTime(),
        Math.min(checkoutTime.getTime(), arrivedAt.getTime() + MAX_VISIT_MS),
    ));

    // Every write below applies only while the visit is still open, so a caller
    // that lost a race to another departure changes nothing and gets [].
    const closeOpenVisit = async () => {
        const { count } = await db.visit.updateMany({
            where: { id: visitId, departedAt: null, ...LIVE_VISIT },
            data: { departedAt: departure, departedVia: source, facilityCloseId },
        });
        if (count === 0) return [];
        invalidateAttendanceCache();
        specTrace("VisitDepart", { p: participantId, visitId, via: source, t: departure.getTime(), closeId: facilityCloseId });
        return [await db.visit.findUniqueOrThrow({ where: { id: visitId } })];
    };

    const relevantProgramIds = departure > arrivedAt ? await getRelevantProgramIds(participantId, db) : [];

    if (relevantProgramIds.length === 0) {
        // No programs enrolled, just close the visit normally
        return closeOpenVisit();
    }

    // Find all events in these programs that fall between arrival and departure
    const eventsDuringStay = await db.event.findMany({
        where: {
            programId: { in: relevantProgramIds },
            // An event overlaps if it starts before checkout time AND ends after arrival time
            startAt: { lt: departure },
            endAt: { gt: arrivedAt }
        },
        orderBy: { startAt: 'asc' }
    });

    if (eventsDuringStay.length === 0) {
        // No relevant events during their stay, just close normally
        return closeOpenVisit();
    }

    // We have at least one event. We need to chunk the visit by deleting the
    // original open visit and recreating the chunks atomically.
    const chunk = async (tx: TxClient) => {
        // Lock the events before the visit, the order a session cancel takes, so the two never deadlock.
        await tx.$queryRaw`SELECT id FROM "Event" WHERE id IN (${Prisma.join(eventsDuringStay.map(e => e.id))}) ORDER BY id FOR KEY SHARE`;
        const { count } = await tx.visit.deleteMany({ where: { id: visitId, departedAt: null, ...LIVE_VISIT } });
        if (count === 0) return [];
        specTrace("VisitDepart", { p: participantId, visitId, via: source, t: departure.getTime(), closeId: facilityCloseId, chunked: true });

        const createdVisits = [];
        let currentIterStart = arrivedAt;

        for (let i = 0; i < eventsDuringStay.length; i++) {
            const event = eventsDuringStay[i];
            const nextEvent = eventsDuringStay[i + 1];

            // If there's a gap between current time and the event start time,
            // create an unassociated visit for the gap time
            if (currentIterStart < event.startAt) {
                const gapEnd = event.startAt < departure ? event.startAt : departure;
                if (currentIterStart < gapEnd) {
                    createdVisits.push(await tx.visit.create({
                        data: {
                            personId: participantId,
                            arrivedAt: currentIterStart,
                            departedAt: gapEnd,
                            arrivedVia,
                            arrivedLive,
                            departedVia: source,
                            facilityCloseId,
                            associatedEventId: null
                        }
                    }));
                }
                currentIterStart = gapEnd;
            }

            // If we've reached checkout time before the event logic starts, break.
            if (currentIterStart >= departure) {
                break;
            }

            // Create visit associated with the event
            // The boundaries are constrained by arrival, checkout, and event boundaries
            const eventVisitStart = currentIterStart > event.startAt ? currentIterStart : event.startAt;

            // Check out when the next event starts, or when they physically leave
            let eventVisitEnd = departure;
            if (nextEvent && nextEvent.startAt < departure) {
                eventVisitEnd = nextEvent.startAt;
            }

            if (eventVisitStart < eventVisitEnd) {
                createdVisits.push(await tx.visit.create({
                    data: {
                        personId: participantId,
                        arrivedAt: eventVisitStart,
                        departedAt: eventVisitEnd,
                        arrivedVia,
                        arrivedLive,
                        departedVia: source,
                        facilityCloseId,
                        associatedEventId: event.id
                    }
                }));
            }
            currentIterStart = eventVisitEnd;
        }

        // If there is still remaining time after the last event until checkOut time, create one last unassociated visit
        if (currentIterStart < departure) {
            createdVisits.push(await tx.visit.create({
                data: {
                    personId: participantId,
                    arrivedAt: currentIterStart,
                    departedAt: departure,
                    arrivedVia,
                    arrivedLive,
                    departedVia: source,
                    facilityCloseId,
                    associatedEventId: null
                }
            }));
        }

        return createdVisits;
    };

    // If we were handed a transaction client (caller already opened one — e.g.
    // the scan route's per-participant lock), the chunking joins it as a
    // savepoint, so it commits or rolls back with the caller. Otherwise open our own transaction so the delete + recreates stay atomic.
    const created = await withTx(db, chunk);
    invalidateAttendanceCache();
    return created;
}
