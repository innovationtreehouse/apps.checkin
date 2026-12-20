import { handler, ApiResponseError, badRequest, notFound, unauthorized } from "@/security/handler";
import { correctionSpan, twoDeepProbe } from "@/lib/supervisionHistory";
import prisma from "@/lib/prisma";
import type { Visit } from "@/generated/prisma/client";
import type { TxClient } from "@/lib/db-client";
import { OPEN_VISIT_REFUSAL, parseVisitTime, departureAfterArrival, withinMaxDuration, isUnchangedTime } from "@/lib/visitTimes";
import { invalidateAttendanceCache } from "@/lib/getFullAttendance";
import { correctCloseTime } from "@/lib/attendance/close";
import { lockFacility } from "@/lib/facilityLock";
import { editSignificance, deleteSignificance } from "@/lib/visit/significance";
import { visitSubject } from "@/lib/visit/scope";
import { deliverOutbox, enqueueToList } from "@/lib/emailOutbox";
import { formatDateTime } from "@/lib/time";
import { resolveDisplayTimezone } from "@/lib/appSettings";
import { findVisitOverlaps, openOverlapRefusal, overlapFlag } from "@/lib/visit/overlap";

// Self-correction of a member's own visits, and a household lead's correction
// of their household members' (trust-first): the edit always
// applies — the only gates are validity (times parse, departure after arrival,
// ≤ 24h, closed visits only) and scope. Integrity is post-hoc: every change is
// audited, and a significant one (big delta × trusted old source, doubled when
// an adult edits someone else's record, or any delete) is flagged to the board.
// Recurring-audit note: arbitrary backdate is accepted on purpose here exactly
// as on the sibling POST — self-reported hours are not a security boundary.

async function loadEditableVisit(id: number, actorId: number) {
    const visit = await prisma.visit.findUnique({ where: { id } });
    // Out-of-scope and tombstoned both read as 404 — no existence oracle on
    // other people's visit ids.
    if (!visit || visit.deletedAt) return null;
    if (!(await visitSubject(actorId, visit.personId))) return null;
    return visit;
}

/** Writes the Board's flag for a significant correction in the correction's own transaction. */
function flagBoard(tx: TxClient, kind: "edit" | "delete", visitId: number, actorName: string, byProxy: boolean, score: number, detail: string): Promise<number> {
    return enqueueToList(tx, "board", "attendance.selfCorrectionFlag", {
        scope: byProxy ? "household" : "self",
        change: kind,
        visitId: String(visitId),
        actorName,
        verb: kind === "delete" ? "deleted" : "changed",
        whose: byProxy ? "a household member's" : "one of their own",
        score: String(score),
        detail,
    });
}

export const PATCH = handler<{ id: string }>('PATCH /api/attendance/manual/[id]', async ({ req, auth, params }) => {
    if (auth.type !== 'session') throw unauthorized();
    const userId = auth.user.id;
    const visitId = Number(params.id);
    if (!Number.isInteger(visitId)) throw badRequest("Invalid visit id");

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") throw badRequest("Invalid JSON");
    const { arrivedAt, departedAt } = body;
    if (!arrivedAt && !departedAt) throw badRequest("Nothing to change.");

    const visit = await loadEditableVisit(visitId, userId);
    if (!visit) throw notFound("Visit not found.");
    if (!visit.departedAt) throw new ApiResponseError(409, OPEN_VISIT_REFUSAL);
    const byProxy = visit.personId !== userId;

    const now = new Date();
    let nextArrived = visit.arrivedAt;
    let nextDeparted: Date | null = visit.departedAt;
    let arrivalEdited = false;
    let departureEdited = false;

    if (arrivedAt) {
        const r = parseVisitTime(arrivedAt, "arrival", now);
        if (!r.ok) throw badRequest(r.error);
        arrivalEdited = !isUnchangedTime(r.value, visit.arrivedAt);
        if (arrivalEdited) nextArrived = r.value;
    }
    if (departedAt) {
        const r = parseVisitTime(departedAt, "departure", now);
        if (!r.ok) throw badRequest(r.error);
        departureEdited = !isUnchangedTime(r.value, visit.departedAt);
        if (departureEdited) nextDeparted = r.value;
    }
    if (!arrivalEdited && !departureEdited) throw badRequest("Nothing to change.");

    if (nextDeparted && !departureAfterArrival(nextArrived, nextDeparted)) {
        throw badRequest("Departure time must be after arrival time");
    }
    if (nextDeparted && !withinMaxDuration(nextArrived, nextDeparted)) {
        throw badRequest("A visit cannot be longer than 24 hours.");
    }

    const actorName = auth.user.name ?? `person #${userId}`;
    // Server-side: no TimezoneProvider here, so the configured zone is passed in.
    const timeZone = await resolveDisplayTimezone();

    // Same per-person advisory lock as every other visit write: an edit
    // must not race the kiosk, the sweep, or a concurrent submit. The lock
    // is keyed on the visit's PERSON, not the actor — that is the key the
    // one-open-visit invariant is per, so a lead's edit serializes against
    // the member's own kiosk scan.
    const updated = await prisma.$transaction(async (tx: TxClient): Promise<{ openSince: Date } | { edited: Visit; flag: number | null } | null> => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${Number(visit.personId)})`;
        // Scope and liveness re-asserted under the lock: a DELETE that
        // landed since the pre-check must not have its tombstone overwritten.
        const live = await tx.visit.findFirst({
            where: { id: visitId, personId: visit.personId, deletedAt: null },
        });
        if (!live) return null;
        // The validation above read the visit before the lock; re-check the
        // times that will actually be stored against the row as it is now.
        if (!!live.departedAt !== !!visit.departedAt) {
            throw new ApiResponseError(409, "This visit changed while you were editing it. Reload and try again.");
        }
        if (!arrivalEdited) nextArrived = live.arrivedAt;
        if (!departureEdited) nextDeparted = live.departedAt;
        if (nextDeparted && !departureAfterArrival(nextArrived, nextDeparted)) {
            throw badRequest("Departure time must be after arrival time");
        }
        if (nextDeparted && !withinMaxDuration(nextArrived, nextDeparted)) {
            throw badRequest("A visit cannot be longer than 24 hours.");
        }
        const overlaps = await findVisitOverlaps(tx, visit.personId, { arrivedAt: nextArrived, departedAt: nextDeparted }, visitId);
        if (overlaps.openSince) return { openSince: overlaps.openSince };
        // Scored from the in-lock row, so a write that raced the pre-check can't skew the flag.
        const significance = editSignificance(live, { arrivedAt: nextArrived, departedAt: nextDeparted }, { byProxy });
        const close = departureEdited
            ? await tx.facilityClose.findFirst({
                where: { closerVisitId: visitId, closedById: userId },
                select: { id: true, closedAt: true, closedById: true },
            })
            : null;
        // A close correction locks other visits under the facility lock, so it
        // takes that lock before writing any visit row.
        if (close) await lockFacility(tx);
        // A corrected time becomes a typed clock: an edited arrival stamps
        // arrivedVia TYPED, an edited departure stamps departedVia TYPED.
        // Significance already read the pre-edit source above, so restamping
        // here only sets what the NEXT correction overwrites — a second
        // correction of the same time weighs it as a self-report, not a
        // measurement.
        const twoDeep = await twoDeepProbe(tx, correctionSpan(live, { arrivedAt: nextArrived, departedAt: nextDeparted }));
        const edited = await tx.visit.update({
            where: { id: visitId },
            data: {
                ...(arrivalEdited ? { arrivedAt: nextArrived, arrivedVia: "TYPED" } : {}),
                ...(departureEdited ? { departedAt: nextDeparted, departedVia: "TYPED" } : {}),
            },
        });
        // The closer correcting their own departure corrects the close they made.
        if (close) await correctCloseTime(tx, close, userId, nextDeparted!);
        await tx.auditLog.create({
            data: {
                actorId: userId,
                action: "EDIT",
                tableName: "Visit",
                affectedEntityId: edited.id,
                secondaryAffectedEntity: visit.personId,
                oldData: { id: live.id, arrivedAt: live.arrivedAt, departedAt: live.departedAt, arrivedVia: live.arrivedVia, departedVia: live.departedVia },
                newData: { arrivedAt: nextArrived, departedAt: nextDeparted, type: "self_correction", ...overlapFlag(overlaps.closedIds, significance), ...(await twoDeep.after()) },
            }
        });
        const flag = significance.flagged
            ? await flagBoard(tx, "edit", edited.id, actorName, byProxy, significance.score,
                `${formatDateTime(live.arrivedAt, { timeZone })} → ${formatDateTime(nextArrived, { timeZone })}`)
            : null;
        return { edited, flag };
    }, { maxWait: 5000, timeout: 15000 });
    if (!updated) throw notFound("Visit not found.");
    if ('openSince' in updated) throw new ApiResponseError(409, await openOverlapRefusal(updated.openSince));
    invalidateAttendanceCache();
    const { edited: surviving, flag } = updated;
    // The flag is oversight, never a gate on the member's response: a failed send is the outbox's stuck item.
    if (flag !== null) await deliverOutbox([flag]);

    // The bag, not a hand-built body: stripBag keeps arrivedAt/departedAt for
    // the two subjects the registry grants (their_own / led_households) and
    // drops the 'internal' tombstone columns the raw row carries.
    return { Visit: surviving };
});

export const DELETE = handler<{ id: string }>('DELETE /api/attendance/manual/[id]', async ({ auth, params }) => {
    if (auth.type !== 'session') throw unauthorized();
    const userId = auth.user.id;
    const visitId = Number(params.id);
    if (!Number.isInteger(visitId)) throw badRequest("Invalid visit id");

    const visit = await loadEditableVisit(visitId, userId);
    if (!visit) throw notFound("Visit not found.");
    if (!visit.departedAt) throw new ApiResponseError(409, OPEN_VISIT_REFUSAL);
    const byProxy = visit.personId !== userId;

    const actorName = auth.user.name ?? `person #${userId}`;
    const timeZone = await resolveDisplayTimezone();

    // Tombstone, never a row removal: the deletion is reviewable in the corrections review
    // and reversible by clearing deletedAt. Same advisory lock as above, and
    // scope/liveness re-asserted inside it so a racing second delete is
    // a 404 rather than a re-stamped deletedAt.
    const flag = await prisma.$transaction(async (tx: TxClient) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${Number(visit.personId)})`;
        const live = await tx.visit.findFirst({
            where: { id: visitId, personId: visit.personId, deletedAt: null },
        });
        if (!live) return null;
        const twoDeep = await twoDeepProbe(tx, correctionSpan(live, null));
        const { count } = await tx.visit.updateMany({
            where: { id: visitId, personId: visit.personId, deletedAt: null },
            data: { deletedAt: new Date(), deletedById: userId },
        });
        if (count === 0) return null;
        // Scored and audited from the in-lock row, not the pre-check read.
        const significance = deleteSignificance(live, { byProxy });
        await tx.auditLog.create({
            data: {
                actorId: userId,
                action: "DELETE",
                tableName: "Visit",
                affectedEntityId: visitId,
                secondaryAffectedEntity: visit.personId,
                oldData: { arrivedAt: live.arrivedAt, departedAt: live.departedAt, arrivedVia: live.arrivedVia, departedVia: live.departedVia },
                newData: { type: "self_correction", significance, ...(await twoDeep.after()) },
            }
        });
        // Every delete flags: that is the floor.
        return flagBoard(tx, "delete", visitId, actorName, byProxy, significance.score,
            `Visit ${formatDateTime(live.arrivedAt, { timeZone })} – ${formatDateTime(live.departedAt, { timeZone })} tombstoned.`);
    });
    if (flag === null) throw notFound("Visit not found.");
    invalidateAttendanceCache();
    await deliverOutbox([flag]);

    // Empty bag — a tombstone ships no model data, so the registry declares
    // `envelope: null` and the 200 body is `{}` (stripBag drops any
    // non-model key, so fields like `flagged` cannot ship).
    return {};
});
