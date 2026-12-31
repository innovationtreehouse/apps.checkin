import { NextResponse } from "next/server";
import { logger, logBackendError } from "@/lib/logger";
import { withAuth } from "@/lib/auth";
import prisma from "@/lib/prisma";
import { parseISO } from 'date-fns';
import { fromZonedTime } from 'date-fns-tz';
import { getAppSettings } from "@/lib/appSettings";
import { apiError } from "@/lib/api-response";
import { handler } from "@/security/handler";
import { personActor, recordAudit } from "@/lib/auditActor";
import { expandRecurrence } from "@/lib/programs/rules/eventSchedule";
import { SYSADMIN_OR_BOARD, hasAnyRole } from "@/lib/nav/gates";

// List standalone (one-time) events — those with no associated program.
// Registry-governed (GET /api/events): admission anyRole sysadmin/board;
// envelope null + single-key bag keeps the bare-array response shape. The
// select stays tight (all public-tier columns) as defense in depth.
export const GET = handler('GET /api/events', async () => {
    const events = await prisma.event.findMany({
        where: { programId: null },
        orderBy: { startAt: "desc" },
        select: { id: true, name: true, startAt: true, endAt: true, description: true },
    });
    return { Event: events };
});

type NewEvent = {
    name: string;
    description: string | null;
    programId: number | null;
    startAt: Date;
    endAt: Date;
    recurringGroupId?: string;
};

export const POST = withAuth({}, async (req, auth) => {
    try {
        const body = await req.json().catch(() => null);
        if (!body || typeof body !== "object") return apiError("Invalid JSON", 400);
        const { name, description, programId, startDate, startTime, endTime, recurrence } = body;

        if (!name || !startDate || !startTime || !endTime) {
            return apiError("Missing required fields", 400);
        }

        const user = auth.user;
        const isSysAdminOrBoard = hasAnyRole(user, SYSADMIN_OR_BOARD);
        let isLeadMentor = false;

        if (programId) {
            const currentProgram = await prisma.program.findUnique({ where: { id: parseInt(programId, 10) } });
            if (currentProgram && currentProgram.leadMentorId === user.id) {
                isLeadMentor = true;
            }
        }

        if (!isSysAdminOrBoard && !isLeadMentor) {
            return apiError("Forbidden: Not authorized to create events", 403);
        }

        // Wall-clock times are entered in the org's local timezone; convert to UTC against it.
        const { timezone } = await getAppSettings();

        // Parse baseline dates
        const baseDateString = startDate.includes("T") ? startDate.split("T")[0] : startDate; // YYYY-MM-DD

        // Days are held at UTC midnight, so the server's own zone never enters the arithmetic.
        const firstDay = parseISO(`${baseDateString}T00:00:00Z`);

        const [startHr, startMin] = startTime.split(':').map(Number);
        const [endHr, endMin] = endTime.split(':').map(Number);

        if (isNaN(firstDay.getTime()) || [startHr, startMin, endHr, endMin].some((n) => isNaN(n))) {
            return apiError("Invalid date or time", 400);
        }

        // Each event (single or recurring) spans one day's wall-clock window, so
        // compare time-of-day once here rather than per-iteration. End must be after start.
        if (endHr * 60 + endMin <= startHr * 60 + startMin) {
            return apiError("Event end time must be after start time", 400);
        }

        // The instant a wall-clock time on a day (UTC midnight) falls at in the org timezone.
        const instantAt = (day: Date, hours: number, minutes: number) => {
            const wallClock = new Date(day.getTime() + (hours * 60 + minutes) * 60_000);
            return fromZonedTime(wallClock.toISOString().slice(0, -1), timezone);
        };

        let days: Date[] = [firstDay];
        let recurringGroupId: string | undefined;
        if (recurrence !== undefined && recurrence !== null) {
            const { until, daysOfWeek } = recurrence;
            const series = expandRecurrence({
                startDate: baseDateString,
                until: typeof until === "string" ? until.split("T")[0] : null,
                daysOfWeek: Array.isArray(daysOfWeek) ? daysOfWeek : null,
            });
            if (!series.ok) return apiError(Object.values(series.errors).filter(Boolean).join(" "), 400);
            days = series.days;
            recurringGroupId = crypto.randomUUID();
        }

        const eventsToCreate: NewEvent[] = days.map((day) => ({
            name,
            description: description || null,
            programId: programId ? parseInt(programId, 10) : null,
            startAt: instantAt(day, startHr, startMin),
            endAt: instantAt(day, endHr, endMin),
            ...(recurringGroupId && { recurringGroupId }),
        }));

        // One summary row for the batch, not a row per event.
        const sample = eventsToCreate[0];
        const insertedEvents = await prisma.$transaction(async (tx) => {
            const inserted = await tx.event.createMany({
                data: eventsToCreate
            });
            await recordAudit(tx, personActor(user.id), {
                action: 'CREATE',
                tableName: 'Event',
                affectedEntityId: programId ? parseInt(programId) : 0,
                newData: { count: inserted.count, sample: { ...sample, startAt: sample.startAt.toISOString(), endAt: sample.endAt.toISOString() } }
            });
            return inserted;
        });

        return NextResponse.json({ success: true, count: insertedEvents.count });
    } catch (error: unknown) {
        logger.error("Event creation error:", error);
        await logBackendError(error, "POST /api/events");
        return apiError("Failed to create event(s)", 500);
    }
});
