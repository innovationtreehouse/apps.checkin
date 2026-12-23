import { NextResponse } from "next/server";
import { correctionSpan, twoDeepProbe } from "@/lib/supervisionHistory";
import { logger, logBackendError } from "@/lib/logger";
import prisma from "@/lib/prisma";
import type { Prisma } from "@/generated/prisma/client";
import { withAuth } from "@/lib/auth";
import { apiError } from "@/lib/api-response";
import { OPEN_VISIT_REFUSAL, parseVisitTime, visitSpanError, isUnchangedTime } from "@/lib/visitTimes";
import { editSignificance, deleteSignificance } from "@/lib/visit/significance";
import { handler } from "@/security/handler";
import { invalidateAttendanceCache } from "@/lib/getFullAttendance";
import { correctCloseTime } from "@/lib/attendance/close";
import { lockFacility } from "@/lib/facilityLock";
import { findVisitOverlaps, openOverlapRefusal, overlapFlag } from "@/lib/visit/overlap";
import { assertStaffMayChangeVisitsOf } from "@/lib/visit/scope";
import { ServiceError } from "@checkin/component-kit";
import { visitLogFilter, visitLogPage } from "./visitLog";

// Registry-governed (GET /api/facility/visits): admission anyRole
// sysadmin/board; envelope 'visits'. Nested person carries email (pii) —
// covered by the admin everyones band, and stripped for any role a future
// view adds.
//
// One page of the log, PAGE_SIZE visits, filtered and ordered by the query (./visitLog);
// ./count answers the total for the same filters.
//
// ?closedOut=true lists the visits a close's stamp still ends, newest close
// first. Visit.facilityCloseId says which close: after a pull-back the close log
// names both closes, and this column names the one that stands. Each row carries
// its close's closer name; a nightly sweep has no closer.
//
// ?removed=true lists removed visits among the live ones, with deletedAt and
// deletedById; the bag's Person list names each remover.
export const GET = handler('GET /api/facility/visits', async ({ req }) => {
    const params = new URL(req.url).searchParams;
    const { view, where } = await visitLogFilter(params);
    const page = visitLogPage(view, params);
    if (view === 'withRemoved') return visitsWithRemovers(where, page);
    const visits = await prisma.visit.findMany({
        where,
        ...page,
        select: {
            ...VISIT_LOG_SELECT,
            ...(view === 'closedOut' ? { facilityClose: { select: { closedBy: { select: { name: true } } } } } : {}),
        },
    });

    return { Visit: visits };
});

const VISIT_LOG_SELECT = {
    id: true,
    personId: true,
    arrivedAt: true,
    departedAt: true,
    arrivedVia: true,
    departedVia: true,
    facilityCloseId: true,
    person: { select: { email: true, name: true } },
    event: { select: { name: true } },
} as const;

async function visitsWithRemovers(where: Prisma.VisitWhereInput, page: ReturnType<typeof visitLogPage>) {
    const visits = await prisma.visit.findMany({
        where,
        ...page,
        select: { ...VISIT_LOG_SELECT, deletedAt: true, deletedById: true },
    });
    const removerIds = [...new Set(visits.flatMap((v) => (v.deletedById === null ? [] : [v.deletedById])))];
    const removers = removerIds.length === 0 ? [] : await prisma.person.findMany({
        where: { id: { in: removerIds } },
        select: { id: true, name: true },
    });
    return { Visit: visits, Person: removers };
}

// Every Visit column except the force-close capability fields, which never
// leave the server, in the response or in the audit snapshot.
const VISIT_EDIT_SELECT = {
    id: true,
    personId: true,
    arrivedAt: true,
    departedAt: true,
    arrivedVia: true,
    departedVia: true,
    arrivedLive: true,
    associatedEventId: true,
    deletedAt: true,
    deletedById: true,
    supervisionWarnedAt: true,
    facilityCloseId: true,
} as const satisfies Prisma.VisitSelect;

type EditedVisit = Prisma.VisitGetPayload<{ select: typeof VISIT_EDIT_SELECT }>;

export const PATCH = withAuth(
    { roles: ['isSysadmin', 'isBoardMember'] },
    async (req, auth) => {
        try {
            const body = await req.json().catch(() => null);
            if (!body || typeof body !== "object") return apiError("Invalid JSON", 400);
            const { visitId, arrivedAt, departedAt } = body;

            if (!visitId) {
                return apiError("visitId is required.", 400);
            }

            const existing = await prisma.visit.findUnique({ where: { id: visitId } });
            if (!existing || existing.deletedAt) {
                return apiError("Visit not found.", 404); // also turns a bad id into a clean 404
            }

            const now = new Date();
            let parsedArrived: Date | null = null;
            let parsedDeparted: Date | null = null;

            if (arrivedAt) {
                const r = parseVisitTime(arrivedAt, "arrival", now);
                if (!r.ok) return apiError(r.error, 400);
                parsedArrived = r.value;
            }
            if (departedAt) {
                const r = parseVisitTime(departedAt, "departure", now);
                if (!r.ok) return apiError(r.error, 400);
                parsedDeparted = r.value;
            }

            // Editing a visit is a read-modify-write on this person's visit state, so
            // it takes the same per-person advisory xact lock as /api/scan and re-reads
            // the row inside it — the pre-check above ran unserialized and a racing
            // scan or the facility-close sweep may have closed or removed the visit.
            const result = await prisma.$transaction(async (tx): Promise<{ error: string; status: number } | { openSince: Date } | { visit: EditedVisit }> => {
                await tx.$executeRaw`SELECT pg_advisory_xact_lock(${existing.personId})`;

                const current = await tx.visit.findUnique({ where: { id: visitId }, select: VISIT_EDIT_SELECT });
                if (!current || current.deletedAt) return { error: "Visit not found.", status: 404 as const };
                if (!current.departedAt) return { error: OPEN_VISIT_REFUSAL, status: 409 as const };
                await assertStaffMayChangeVisitsOf(tx, auth.user.id, current.personId);

                const editedArrived = parsedArrived && !isUnchangedTime(parsedArrived, current.arrivedAt) ? parsedArrived : null;
                const editedDeparted = parsedDeparted && !isUnchangedTime(parsedDeparted, current.departedAt) ? parsedDeparted : null;
                const nextArrived = editedArrived ?? current.arrivedAt;
                const nextDeparted = editedDeparted ?? current.departedAt;

                const spanError = visitSpanError(nextArrived, nextDeparted);
                if (spanError) return { error: spanError, status: 400 as const };
                if (!editedArrived && !editedDeparted) {
                    return { error: "Nothing to change.", status: 400 as const };
                }

                const overlaps = await findVisitOverlaps(tx, current.personId, { arrivedAt: nextArrived, departedAt: nextDeparted }, visitId);
                if (overlaps.openSince) return { openSince: overlaps.openSince };

                const close = editedDeparted && auth.type === 'session' && auth.user.isBoardMember
                    ? await tx.facilityClose.findFirst({
                        where: { closerVisitId: visitId },
                        select: { id: true, closedAt: true, closedById: true },
                    })
                    : null;
                // A close correction locks other visits under the facility lock, so it
                // takes that lock before writing any visit row.
                if (close) await lockFacility(tx);

                const twoDeep = await twoDeepProbe(tx, correctionSpan(current, { arrivedAt: nextArrived, departedAt: nextDeparted }));
                const visit = await tx.visit.update({
                    where: { id: visitId },
                    select: VISIT_EDIT_SELECT,
                    data: {
                        // A corrected time becomes a typed clock: an edited
                        // arrival stamps arrivedVia TYPED, a departure staff typed
                        // stamps departedVia TYPED. Significance already read the
                        // pre-edit source (editSignificance below), so restamping
                        // only sets what the NEXT correction overwrites — a second
                        // correction weighs the value as a self-report.
                        ...(editedArrived ? { arrivedAt: nextArrived, arrivedVia: "TYPED" } : {}),
                        ...(editedDeparted ? { departedAt: nextDeparted, departedVia: "TYPED" } : {}),
                    },
                });
                // The board correcting a closer's departure corrects the close they made.
                if (close && auth.type === 'session') await correctCloseTime(tx, close, auth.user.id, nextDeparted);
                // Log the manual edit in the audit trail. secondaryAffectedEntity =
                // the visit's person, so a correction review can tell self from
                // acting-for-another by comparison alone. oldData/
                // significance score against `current` (the in-lock re-read), not
                // the pre-lock `existing` — a racing scan/close can change the row
                // between the two reads.
                if (auth.type === 'session') {
                    await tx.auditLog.create({
                        data: {
                            actorId: auth.user.id,
                            action: "EDIT",
                            tableName: "Visit",
                            affectedEntityId: visitId,
                            secondaryAffectedEntity: current.personId,
                            oldData: JSON.parse(JSON.stringify(current)),
                            newData: JSON.parse(JSON.stringify({
                                ...visit,
                                type: "staff_correction",
                                ...overlapFlag(overlaps.closedIds, editSignificance(current, visit, { byProxy: auth.user.id !== current.personId })),
                                ...(await twoDeep.after()),
                            })),
                        },
                    });
                }
                return { visit };
            }, { maxWait: 5000, timeout: 15000 });

            if ('error' in result) return apiError(result.error, result.status);
            if ('openSince' in result) return apiError(await openOverlapRefusal(result.openSince), 409);
            invalidateAttendanceCache();

            return NextResponse.json({ visit: result.visit });
        } catch (error) {
            if (error instanceof ServiceError) return apiError(error.message, error.status);
            logger.error("Update visit error:", error);
            await logBackendError(error, "PATCH /api/facility/visits");
            return apiError("Internal Server Error", 500);
        }
    }
);

export const DELETE = withAuth(
    { roles: ['isSysadmin', 'isBoardMember'] },
    async (req, auth) => {
        try {
            const body = await req.json().catch(() => null);
            if (!body || typeof body !== "object") return apiError("Invalid JSON", 400);
            const { visitId } = body;

            if (!visitId) {
                return apiError("visitId is required.", 400);
            }

            const existing = await prisma.visit.findUnique({ where: { id: visitId } });
            if (!existing || existing.deletedAt) {
                return apiError("Visit not found.", 404);
            }

            // Same per-person advisory xact lock as the PATCH above, with the
            // existence check re-run inside it so a racing delete can't tombstone
            // the row twice and overwrite who deleted it.
            const removed = await prisma.$transaction(async (tx) => {
                await tx.$executeRaw`SELECT pg_advisory_xact_lock(${existing.personId})`;

                const current = await tx.visit.findUnique({ where: { id: visitId }, select: VISIT_EDIT_SELECT });
                if (!current || current.deletedAt) return null;
                if (!current.departedAt) return "open" as const;
                await assertStaffMayChangeVisitsOf(tx, auth.user.id, current.personId);

                const twoDeep = await twoDeepProbe(tx, correctionSpan(current, null));
                // Tombstone, matching the member's own self-delete: a deleted visit
                // keeps its row so the deletion stays reviewable and reversible.
                await tx.visit.update({
                    where: { id: visitId },
                    data: { deletedAt: new Date(), deletedById: auth.type === 'session' ? auth.user.id : null },
                });
                // Log the manual deletion in the audit trail — oldData carries the
                // pre-delete row so the review needs no join.
                if (auth.type === 'session') {
                    await tx.auditLog.create({
                        data: {
                            actorId: auth.user.id,
                            action: "DELETE",
                            tableName: "Visit",
                            affectedEntityId: visitId,
                            secondaryAffectedEntity: current.personId,
                            oldData: JSON.parse(JSON.stringify(current)),
                            newData: { type: "staff_removal", significance: deleteSignificance(current, { byProxy: auth.user.id !== current.personId }), ...(await twoDeep.after()) },
                        },
                    });
                }
                return current;
            }, { maxWait: 5000, timeout: 15000 });

            if (!removed) return apiError("Visit not found.", 404);
            if (removed === "open") return apiError(OPEN_VISIT_REFUSAL, 409);
            invalidateAttendanceCache();

            return NextResponse.json({ success: true });
        } catch (error) {
            if (error instanceof ServiceError) return apiError(error.message, error.status);
            logger.error("Delete visit error:", error);
            await logBackendError(error, "DELETE /api/facility/visits");
            return apiError("Internal Server Error", 500);
        }
    }
);
