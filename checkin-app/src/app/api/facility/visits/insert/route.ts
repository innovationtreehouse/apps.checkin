import prisma from "@/lib/prisma";
import { correctionSpan, twoDeepProbe } from "@/lib/supervisionHistory";
import type { Visit } from "@/generated/prisma/client";
import type { TxClient } from "@/lib/db-client";
import { handler, ApiResponseError, badRequest, notFound, unauthorized } from "@/security/handler";
import { parseVisitTime, visitSpanError } from "@/lib/visitTimes";
import { findAssociatedEventAt } from "@/lib/attendanceTransitions";
import { invalidateAttendanceCache } from "@/lib/getFullAttendance";
import { findVisitOverlaps, openOverlapRefusal, overlapFlag } from "@/lib/visit/overlap";
import { createSignificance } from "@/lib/visit/significance";
import { assertStaffMayChangeVisitsOf } from "@/lib/visit/scope";
import { ServiceError } from "@checkin/component-kit";
import { appendPresenceEvent, PresenceClass } from "@/lib/presence/events";

// Staff insert-for-others at an arbitrary past time: the path for a
// genuine unenrolled walk-in, which the event-roster mark (program-scoped, event
// window) and the kiosk (live, badge-driven) cannot record. Unlike the
// self-service route the target personId IS taken from the body — that is the
// point of the endpoint — so the role gate is the whole boundary. Declared in
// the security registry (POST /api/facility/visits/insert).
export const POST = handler('POST /api/facility/visits/insert', async ({ req, auth }) => {
    if (auth.type !== 'session') throw unauthorized();

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") throw badRequest("Invalid JSON");
    const { personId, arrivedAt, departedAt } = body;

    if (!personId) throw badRequest("personId is required.");
    if (!arrivedAt) throw badRequest("Arrival time is required");
    // Closed visits only. An open one would put someone on the live
    // in-the-building roster on staff say-so, and leave an open visit
    // nobody will badge out of; the kiosk owns live presence.
    if (!departedAt) throw badRequest("Departure time is required.");

    const now = new Date();
    const ar = parseVisitTime(arrivedAt, "arrival", now);
    if (!ar.ok) throw badRequest(ar.error);
    const dr = parseVisitTime(departedAt, "departure", now);
    if (!dr.ok) throw badRequest(dr.error);
    const spanError = visitSpanError(ar.value, dr.value);
    if (spanError) throw badRequest(spanError);

    const subjectId = Number(personId);
    const person = await prisma.person.findFirst({
        where: { id: subjectId },
        select: { id: true },
    });
    if (!person) throw notFound("Person not found.");

    const eventId = await findAssociatedEventAt(subjectId, ar.value);

    // Same per-person advisory lock as every other visit write, so this
    // insert can't race the kiosk or the facility-close sweep.
    const result = await prisma.$transaction(async (tx: TxClient): Promise<{ openSince: Date } | { visit: Visit }> => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${subjectId})`;
        await assertStaffMayChangeVisitsOf(tx, auth.user.id, subjectId);
        const overlaps = await findVisitOverlaps(tx, subjectId, { arrivedAt: ar.value, departedAt: dr.value });
        if (overlaps.openSince) return { openSince: overlaps.openSince };
        const twoDeep = await twoDeepProbe(tx, correctionSpan(null, { arrivedAt: ar.value, departedAt: dr.value }));
        const visit = await tx.visit.create({
            data: {
                personId: subjectId,
                arrivedAt: ar.value,
                departedAt: dr.value,
                // Typed clocks, staff actor. How is TYPED; who is the audit
                // actor vs subject. Not LEAD_MARKED (that is an event
                // window, no clock).
                arrivedVia: "TYPED",
                departedVia: "TYPED",
                associatedEventId: eventId,
            },
        });
        await appendPresenceEvent(tx, {
            personId: subjectId,
            occurredAt: ar.value,
            direction: "IN",
            source: "TYPED",
            classification: PresenceClass.PROJECTED,
            visitId: visit.id,
        });
        await appendPresenceEvent(tx, {
            personId: subjectId,
            occurredAt: dr.value,
            direction: "OUT",
            source: "TYPED",
            classification: PresenceClass.PROJECTED,
            visitId: visit.id,
        });
        await tx.auditLog.create({
            data: {
                actorId: auth.user.id,
                action: "CREATE",
                tableName: "Visit",
                affectedEntityId: visit.id,
                secondaryAffectedEntity: subjectId,
                newData: { arrivedAt: ar.value, departedAt: dr.value, type: "staff_entry", ...overlapFlag(overlaps.closedIds, createSignificance()), ...(await twoDeep.after()) },
            },
        });
        return { visit };
    }).catch((e: unknown) => {
        if (e instanceof ServiceError) throw new ApiResponseError(e.status, e.message);
        throw e;
    });
    if ('openSince' in result) throw new ApiResponseError(409, await openOverlapRefusal(result.openSince));
    // A closed keyholder visit can cover someone's arrival and clear their
    // "no keyholder" mark on the live roster.
    invalidateAttendanceCache();

    return { Visit: result.visit };
});
