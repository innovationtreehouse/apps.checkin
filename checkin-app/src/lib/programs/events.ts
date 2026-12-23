import { formatInTimeZone, fromZonedTime } from "date-fns-tz";
import prisma from "@/lib/prisma";
import { Prisma, type Event, type Visit } from "@/generated/prisma/client";
import { parseVisitTime, visitSpanError } from "@/lib/visitTimes";
import { LIVE_VISIT } from "@/lib/visit/filters";
import { invalidateAttendanceCache } from "@/lib/getFullAttendance";
import { editSignificance, deleteSignificance, createSignificance } from "@/lib/visit/significance";
import { intervalsOverlap } from "@/lib/attendanceConflicts";
import { findVisitOverlaps, openOverlapRefusal, overlapFlag } from "@/lib/visit/overlap";
import { OPEN_VISIT_REFUSAL } from "@/lib/visitTimes";
import { ENROLLED_PARTICIPANT } from "@/lib/person/filters";
import { lockLiveHouseholdsOf } from "@/lib/household/archiveGuard";
import { ServiceError } from "@checkin/component-kit";
import { personActor, recordAudit } from "@/lib/auditActor";
import type { TxClient } from "@/lib/db-client";
import { resolveDisplayTimezone } from "@/lib/appSettings";
import { formatDate, parseDateOnly } from "@/lib/time";
import { PAST_EVENT_CODE } from "@/lib/programs/eventRefusalCodes";
import { SYSADMIN_OR_BOARD, hasAnyRole } from "@/lib/roleChecks";

export interface EventEditor {
    id: number;
    isSysadmin: boolean;
    isBoardMember: boolean;
}

/** The event being edited and what the actor is to its program. */
export interface EventEditContext {
    event: Prisma.EventGetPayload<{ include: { program: { include: { volunteers: true } } } }>;
    actorId: number;
    isSysAdminOrBoard: boolean;
    isLeadMentor: boolean;
    isCoreVolunteer: boolean;
}

export type EventRefusal = "invalid" | "forbidden" | "conflict";

export type EventEditResult<T> =
    | { ok: true; value: T }
    | { ok: false; refusal: EventRefusal; message: string; code?: string };

const refuse = (refusal: EventRefusal, message: string, code?: string) => ({ ok: false as const, refusal, message, ...(code ? { code } : {}) });

export async function loadEventEditContext(eventId: number, actor: EventEditor): Promise<EventEditContext | null> {
    const event = await prisma.event.findUnique({
        where: { id: eventId },
        include: { program: { include: { volunteers: true } } }
    });
    if (!event) return null;

    return {
        event,
        actorId: actor.id,
        isSysAdminOrBoard: hasAnyRole(actor, SYSADMIN_OR_BOARD),
        isLeadMentor: event.program?.leadMentorId === actor.id,
        isCoreVolunteer: event.program?.volunteers?.some(v => v.personId === actor.id && v.isCore) || false,
    };
}

export async function confirmAttendance(ctx: EventEditContext): Promise<EventEditResult<{ event: Event }>> {
    if (!ctx.isSysAdminOrBoard && !ctx.isLeadMentor && !ctx.isCoreVolunteer) {
        return refuse("forbidden", "Forbidden: Not authorized to confirm attendance");
    }

    const updatedEvent = await prisma.event.update({
        where: { id: ctx.event.id },
        data: {
            attendanceConfirmedAt: new Date(),
            attendanceConfirmedById: ctx.actorId
        }
    });

    return { ok: true, value: { event: updatedEvent } };
}

export interface EventTimeEdit {
    action: "editTime" | "cancel";
    startAt?: string;
    endAt?: string;
    /** Apply to this event and every later one in its recurring series. */
    applyToFuture?: boolean;
}

const ATTENDED_CANCEL_REFUSAL = "This session has attendance; only the Board or a sysadmin can cancel it.";

async function attendedSeriesRefusal(session: Pick<Event, "startAt">): Promise<string> {
    const date = formatDate(session.startAt, { timeZone: await resolveDisplayTimezone(), dateStyle: "medium" });
    return `The ${date} session has attendance; only the Board or a sysadmin can cancel it. Nothing in the series was cancelled.`;
}

/** An instant's wall-clock reading in `timeZone`, as milliseconds on a scale with no clock changes. */
function wallClockMs(instant: Date, timeZone: string): number {
    return Date.parse(formatInTimeZone(instant, timeZone, "yyyy-MM-dd'T'HH:mm:ss.SSS'Z'"));
}

/**
 * Move an instant by a wall-clock amount in `timeZone`, so 18:00 stays 18:00 across a clock change.
 * A result in the hour skipped in spring lands one hour earlier.
 */
function shiftWallClock(instant: Date, shiftMs: number, timeZone: string): Date {
    if (shiftMs === 0) return instant;
    const shifted = new Date(wallClockMs(instant, timeZone) + shiftMs);
    return fromZonedTime(shifted.toISOString().slice(0, -1), timeZone);
}

/** Reschedule or cancel an event, alone or with the rest of its series. */
export async function editEventTime(
    ctx: EventEditContext,
    { action, startAt, endAt, applyToFuture }: EventTimeEdit,
): Promise<EventEditResult<{ count?: number; event?: Event }>> {
    const { event } = ctx;
    // Core volunteers can't edit or cancel events. Only lead mentors, isSysadmin, board.
    if (!ctx.isSysAdminOrBoard && !ctx.isLeadMentor) {
        return refuse("forbidden", "Forbidden: Only Program Leaders or Admins can edit/cancel events");
    }

    // Block edits to an event that has already finished — rescheduling a
    // past event is meaningless. Use endAt (not startAt) so an in-progress
    // event still edits.
    if (action === 'editTime' && event.endAt.getTime() < Date.now()) {
        return refuse("invalid", "Cannot edit a past event", PAST_EVENT_CODE);
    }

    // parseDateOnly also refuses a date-time on a day the calendar lacks, which `Date` would roll over.
    const newStartAt = startAt ? parseDateOnly(startAt) : null;
    const newEndAt = endAt ? parseDateOnly(endAt) : null;
    if (action === 'editTime' && [newStartAt, newEndAt].some(d => d && isNaN(d.getTime()))) {
        return refuse("invalid", "Invalid start or end time");
    }

    const edited = { id: event.id, startAt: newStartAt ?? event.startAt, endAt: newEndAt ?? event.endAt };
    const endsBeforeStart = (e: Pick<Event, "startAt" | "endAt">) => e.endAt.getTime() <= e.startAt.getTime();
    const endBeforeStartRefusal = () => refuse("invalid", "Event end time must be after start time");
    if (action === 'editTime' && endsBeforeStart(edited)) return endBeforeStartRefusal();

    if (applyToFuture && event.recurringGroupId) {
        const futureEvents = await prisma.event.findMany({
            where: {
                recurringGroupId: event.recurringGroupId,
                startAt: { gte: event.startAt }
            }
        });

        if (action === 'cancel') {
            const attended = await prisma.$transaction(tx => cancelEvents(tx, ctx, futureEvents));
            if (attended) return refuse("forbidden", await attendedSeriesRefusal(attended));
            invalidateAttendanceCache();
            return { ok: true, value: { count: futureEvents.length } };
        }

        const timeZone = await resolveDisplayTimezone();
        const startShiftMs = wallClockMs(edited.startAt, timeZone) - wallClockMs(event.startAt, timeZone);
        const endShiftMs = wallClockMs(edited.endAt, timeZone) - wallClockMs(event.endAt, timeZone);
        // The edited session takes the submitted instants as they are.
        const moved = futureEvents.map(fe => fe.id === event.id ? edited : {
            id: fe.id,
            startAt: shiftWallClock(fe.startAt, startShiftMs, timeZone),
            endAt: shiftWallClock(fe.endAt, endShiftMs, timeZone),
        });
        // A series shift can invert a later session even when the edited one is valid.
        if (moved.some(endsBeforeStart)) return endBeforeStartRefusal();

        const ops: Prisma.PrismaPromise<unknown>[] = moved.map(({ id, startAt, endAt }) =>
            prisma.event.update({ where: { id }, data: { startAt, endAt } }));
        await prisma.$transaction(ops);
        return { ok: true, value: { count: futureEvents.length } };
    }

    // Apply ONLY to this single event
    if (action === 'cancel') {
        if (await prisma.$transaction(tx => cancelEvents(tx, ctx, [event]))) {
            return refuse("forbidden", ATTENDED_CANCEL_REFUSAL);
        }
        invalidateAttendanceCache();
        return { ok: true, value: {} };
    }

    const updatedEvent = await prisma.event.update({
        where: { id: event.id },
        data: { startAt: edited.startAt, endAt: edited.endAt }
    });
    return { ok: true, value: { event: updatedEvent } };
}

/** The earliest of `events` that has started and has a live visit among `visits`. */
function startedSessionWithLiveVisit(events: Event[], visits: Pick<Visit, "associatedEventId" | "deletedAt">[]): Event | null {
    const now = Date.now();
    const attendedIds = new Set(visits.filter(v => v.deletedAt === null).map(v => v.associatedEventId));
    return events
        .filter(e => e.startAt.getTime() <= now && attendedIds.has(e.id))
        .sort((a, b) => a.startAt.getTime() - b.startAt.getTime())[0] ?? null;
}

/**
 * Delete events with their RSVPs, detaching their visits first. Each detached
 * visit and each deleted event gets an audit row naming the actor. Unless the
 * actor is the Board or a sysadmin, a started session with a live visit stops
 * the cancel before any write and is returned.
 */
async function cancelEvents(tx: TxClient, ctx: EventEditContext, events: Event[]): Promise<Event | null> {
    const actor = personActor(ctx.actorId);
    const eventIds = events.map(e => e.id);
    // A visit write linking to an event holds a key-share lock on it, so this waits for
    // in-flight writers and makes later ones wait for the delete, before visits are read.
    await tx.$queryRaw`SELECT id FROM "Event" WHERE id IN (${Prisma.join(eventIds)}) ORDER BY id FOR UPDATE`;
    const visits = await tx.visit.findMany({ where: { associatedEventId: { in: eventIds } } });

    if (!ctx.isSysAdminOrBoard) {
        const attended = startedSessionWithLiveVisit(events, visits);
        if (attended) return attended;
    }

    await tx.rSVP.deleteMany({ where: { eventId: { in: eventIds } } });
    if (visits.length > 0) {
        await tx.visit.updateMany({ where: { id: { in: visits.map(v => v.id) } }, data: { associatedEventId: null } });
        await tx.auditLog.createMany({
            data: visits.map(v => ({
                ...actor,
                action: "EDIT" as const,
                tableName: "Visit",
                affectedEntityId: v.id,
                secondaryAffectedEntity: v.personId,
                oldData: {
                    arrivedAt: v.arrivedAt, departedAt: v.departedAt,
                    arrivedVia: v.arrivedVia, departedVia: v.departedVia,
                    associatedEventId: v.associatedEventId
                },
                // An unlink moves no time, so it scores 0 and never flags.
                newData: { associatedEventId: null, type: "event_cancelled", significance: editSignificance(v, v) },
            }))
        });
    }
    await tx.event.deleteMany({ where: { id: { in: eventIds } } });
    for (const e of events) {
        await recordAudit(tx, actor, {
            action: "DELETE",
            tableName: "Event",
            affectedEntityId: e.id,
            secondaryAffectedEntity: e.programId,
            oldData: {
                programId: e.programId, name: e.name,
                startAt: e.startAt.toISOString(), endAt: e.endAt.toISOString(),
                recurringGroupId: e.recurringGroupId,
            },
        });
    }
    return null;
}

export interface AttendanceCorrection {
    personId?: unknown;
    status?: unknown;
    arrivedAt?: string;
    departedAt?: string;
}

/**
 * A lead's Present/Absent correction of one person's visit to this event. A
 * Present mark records attendance: it links a kiosk visit covering the session,
 * or else writes a closed visit. It never opens a visit or ends one.
 */
export async function manualEditAttendance(
    ctx: EventEditContext,
    { personId, status, arrivedAt, departedAt }: AttendanceCorrection,
): Promise<EventEditResult<Record<string, never>>> {
    const { event, actorId: userId } = ctx;
    const eventId = event.id;
    if (!ctx.isSysAdminOrBoard && !ctx.isLeadMentor && !ctx.isCoreVolunteer) {
        return refuse("forbidden", "Forbidden: Not authorized to edit attendance");
    }

    if (!personId || !status) {
        return refuse("invalid", "Missing required fields");
    }

    // Authz on the TARGET: the participant must be enrolled or volunteering
    // in this event's program. Without this a lead mentor could write a
    // presence record for anyone in the system (see attendance POST). A
    // program-less event is reachable only by admin/board (lead/core-vol
    // authz above requires a program), so there is no IDOR to guard there.
    const targetId = Number(personId);
    if (event.programId != null) {
        const [enrolled, volunteering] = await Promise.all([
            // Someone who has withdrawn stays correctable for sessions that started before they left.
            prisma.programParticipant.findFirst({
                where: { programId: event.programId, personId: targetId, OR: [ENROLLED_PARTICIPANT, { status: "WITHDRAWN", endedAt: { gt: event.startAt } }] },
                select: { personId: true },
            }),
            prisma.programVolunteer.findFirst({ where: { programId: event.programId, personId: targetId }, select: { personId: true } }),
        ]);
        if (!enrolled && !volunteering) {
            return refuse("invalid", "Participant is not enrolled or volunteering in this program");
        }
    }

    // Input validation before the lock — it depends on nothing we read.
    let dep: Date | null = null;
    let arrival: Date | null = null;
    if (status === 'Present') {
        const now = new Date();
        if (now < event.startAt) {
            return refuse("invalid", "Attendance can be marked once the session has started.");
        }
        if (!arrivedAt) {
            return refuse("invalid", "Arrival time is required for Present status");
        }
        if (!departedAt) {
            return refuse("invalid", "Departure time is required for Present status");
        }

        const ar = parseVisitTime(arrivedAt, "arrival", now);
        if (!ar.ok) return refuse("invalid", ar.error);
        arrival = ar.value;

        const dr = parseVisitTime(departedAt, "departure", now);
        if (!dr.ok) return refuse("invalid", dr.error);
        const spanError = visitSpanError(ar.value, dr.value);
        if (spanError) return refuse("invalid", spanError);
        dep = dr.value;
    }

    // Read-modify-write on this person's visit state, exactly like /api/scan
    // and /api/attendance/manual: take the per-person advisory xact lock so a
    // correction can't race a kiosk scan or the facility-close sweep, and
    // re-read the visit state inside the lock. Returns an error message to
    // surface as a refusal, or null on success.
    const failure = await prisma.$transaction(async (tx): Promise<string | { openSince: Date } | null> => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${targetId})`;
        await lockLiveHouseholdsOf(tx, [targetId]);

        if (status === 'Absent') {
            // An open visit (departedAt = null) means they physically scanned in
            // and are currently on-site. Deleting it would destroy the live
            // roster of who's in the building — reject instead.
            const openVisit = await tx.visit.findFirst({
                where: { personId: targetId, associatedEventId: eventId, departedAt: null, ...LIVE_VISIT }
            });
            if (openVisit) {
                return OPEN_VISIT_REFUSAL;
            }
            const closed = await tx.visit.findMany({
                where: { personId: targetId, associatedEventId: eventId, ...LIVE_VISIT }
            });
            // A badged visit proves the person was in the building, so Absent
            // only detaches it from this session; it still counts toward facility hours.
            const scanned = closed.filter(v => v.arrivedVia === "SCANNER");
            if (scanned.length > 0) {
                await tx.visit.updateMany({
                    where: { id: { in: scanned.map(v => v.id) }, ...LIVE_VISIT },
                    data: { associatedEventId: null }
                });
                await tx.auditLog.createMany({
                    data: scanned.map(v => ({
                        actorId: userId,
                        action: "EDIT",
                        tableName: "Visit",
                        affectedEntityId: v.id,
                        secondaryAffectedEntity: targetId,
                        oldData: {
                            arrivedAt: v.arrivedAt, departedAt: v.departedAt,
                            arrivedVia: v.arrivedVia, departedVia: v.departedVia,
                            associatedEventId: eventId
                        },
                        // An unlink moves no time, so it scores 0 and never flags.
                        newData: {
                            associatedEventId: null, type: "lead_attendance_correction", status: "Absent",
                            significance: editSignificance(v, v),
                        },
                    }))
                });
            }
            // Any other visit is cleared as a TOMBSTONE, never a row removal,
            // so a lead's Absent mark is as reversible and reviewable as the
            // member's own delete. An already-tombstoned row is left alone: it
            // is the record of an earlier deletion.
            const doomed = closed.filter(v => v.arrivedVia !== "SCANNER");
            if (doomed.length > 0) {
                await tx.visit.updateMany({
                    where: { id: { in: doomed.map(v => v.id) }, ...LIVE_VISIT },
                    data: { deletedAt: new Date(), deletedById: userId }
                });
                // Every human visit-write logs.
                // Inside the lock, so the rows audited are exactly the rows
                // tombstoned — no racing delete can strand a DELETE row
                // crediting this lead with someone else's deletion.
                await tx.auditLog.createMany({
                    data: doomed.map(v => ({
                        actorId: userId,
                        action: "DELETE",
                        tableName: "Visit",
                        affectedEntityId: v.id,
                        secondaryAffectedEntity: targetId,
                        oldData: {
                            arrivedAt: v.arrivedAt, departedAt: v.departedAt,
                            arrivedVia: v.arrivedVia, departedVia: v.departedVia,
                            associatedEventId: v.associatedEventId
                        },
                        newData: {
                            type: "lead_attendance_correction", status: "Absent",
                            significance: deleteSignificance(v, { byProxy: userId !== targetId }),
                        }
                    }))
                });
            }
            return null;
        }

        if (status !== 'Present') return null;

        const visits = await tx.visit.findMany({ where: { personId: targetId, ...LIVE_VISIT } });
        const marked = { arrivedAt: arrival!, departedAt: dep };
        const session = { arrivedAt: event.startAt, departedAt: event.endAt };
        const existingVisit = visits.find(v => v.associatedEventId === eventId && !v.departedAt)
            ?? visits.find(v => v.associatedEventId === eventId);

        // Only the kiosk or the nightly close ends an open visit.
        if (existingVisit && !existingVisit.departedAt) return null;

        const covering = existingVisit ? undefined : visits.find(v => v.associatedEventId === null && (
            (v.arrivedVia === "SCANNER" && intervalsOverlap(v, session)) ||
            (!v.departedAt && intervalsOverlap(v, marked))
        ));
        if (covering) {
            await tx.visit.update({ where: { id: covering.id }, data: { associatedEventId: eventId } });
            await tx.auditLog.create({
                data: {
                    actorId: userId,
                    action: "EDIT",
                    tableName: "Visit",
                    affectedEntityId: covering.id,
                    secondaryAffectedEntity: targetId,
                    oldData: { associatedEventId: null },
                    // A link moves no time, so it scores 0 and never flags.
                    newData: {
                        associatedEventId: eventId, type: "lead_attendance_correction", status: "Present",
                        significance: editSignificance(covering, covering),
                    },
                }
            });
            return null;
        }

        const overlaps = await findVisitOverlaps(tx, targetId, marked, existingVisit?.id);
        if (overlaps.openSince) return { openSince: overlaps.openSince };

        // arrivedVia records how the arrival was measured, not who last
        // touched the row. A visit this mark creates is staff-asserted
        // (createTimes -> LEAD_MARKED). A correction that keeps the arrival
        // keeps its source; one that moves it restamps TYPED on the update
        // branch below, so the next correction weighs it as a self-report. A
        // departure the lead typed is staff-asserted whatever the arrival was.
        const times = {
            arrivedAt: arrival!,
            departedAt: dep,
            departedVia: "LEAD_MARKED"
        } satisfies Prisma.VisitUncheckedUpdateInput;
        const createTimes = { ...times, arrivedVia: "LEAD_MARKED" } satisfies Prisma.VisitUncheckedUpdateInput;

        // Every human visit-write logs, with
        // secondaryAffectedEntity = the subject so a correction review
        // reads actor ≠ subject without a join (§6.6).
        if (existingVisit) {
            // Restamp the arrival source only when the lead actually moved
            // the arrival time — a Present mark that only re-times the
            // departure leaves the measured arrival, and its source, untouched. Compare at minute
            // granularity: the client's datetime-local input is minute-
            // precision, so an untouched sub-minute arrival round-trips to a
            // slightly different value; only a whole-minute move is a real
            // correction. ponytail: minute granularity, tighten if a
            // finer-grained caller ever needs it.
            const arrivalChanged =
                Math.floor(arrival!.getTime() / 60000) !== Math.floor(existingVisit.arrivedAt.getTime() / 60000);
            const updated = await tx.visit.update({
                where: { id: existingVisit.id },
                data: {
                    ...times,
                    associatedEventId: eventId,
                    ...(arrivalChanged ? { arrivedVia: "TYPED" } : {}),
                }
            });
            await tx.auditLog.create({
                data: {
                    actorId: userId,
                    action: "EDIT",
                    tableName: "Visit",
                    affectedEntityId: updated.id,
                    secondaryAffectedEntity: targetId,
                    oldData: {
                        arrivedAt: existingVisit.arrivedAt, departedAt: existingVisit.departedAt,
                        arrivedVia: existingVisit.arrivedVia, departedVia: existingVisit.departedVia,
                        associatedEventId: existingVisit.associatedEventId
                    },
                    newData: {
                        ...times, type: "lead_attendance_correction", status: "Present",
                        ...overlapFlag(overlaps.closedIds, editSignificance(existingVisit, { arrivedAt: arrival!, departedAt: dep }, { byProxy: userId !== targetId })),
                    }
                }
            });
        } else {
            const created = await tx.visit.create({
                data: { ...createTimes, personId: targetId, associatedEventId: eventId }
            });
            await tx.auditLog.create({
                data: {
                    actorId: userId,
                    action: "CREATE",
                    tableName: "Visit",
                    affectedEntityId: created.id,
                    secondaryAffectedEntity: targetId,
                    newData: { ...createTimes, type: "lead_attendance_correction", status: "Present", ...overlapFlag(overlaps.closedIds, createSignificance()) }
                }
            });
        }
        return null;
    }, { maxWait: 5000, timeout: 15000 }).catch((e: unknown) => {
        if (e instanceof ServiceError) return e;
        throw e;
    });
    if (failure instanceof ServiceError) return refuse("conflict", failure.message);
    invalidateAttendanceCache();

    if (failure) return refuse("invalid", typeof failure === "string" ? failure : await openOverlapRefusal(failure.openSince));
    return { ok: true, value: {} };
}
