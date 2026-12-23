import { NextResponse } from "next/server";
import { orgToday } from "@/lib/appSettings";
import { logger, logBackendError } from "@/lib/logger";
import prisma from "@/lib/prisma";
import { withAuth } from "@/lib/auth";
import { handler, notFound, badRequest } from "@/security/handler";
import { apiError } from "@/lib/api-response";
import { ENROLLED_PARTICIPANT } from "@/lib/person/filters";
import { LIVE_VISIT } from "@/lib/visit/filters";
import { emailWithheldParticipants, rosterPerson, withholdEmail } from "@/lib/person/leaderEmail";
import {
    loadEventEditContext,
    confirmAttendance,
    editEventTime,
    manualEditAttendance,
    type EventEditResult,
    type EventRefusal,
} from "@/lib/programs/events";
import { SYSADMIN_OR_BOARD, hasAnyRole } from "@/lib/nav/gates";

// FAIL-CLOSED, staff-only. This payload is fundamentally a roster — who is
// enrolled / RSVP'd / attended — and a participant's name, id, and the very
// existence of their enrollment/RSVP/Visit row are all tier 'public'. So the
// handler's per-FIELD stripping (which protects email/phone/dob) CANNOT hide the
// association "person <-> this event": stripping a non-staff caller to 'public'
// still leaks the whole attendee name list (incl. youth). Field-tiering guards
// fields; only admission guards the association. So we gate admission here.
//
// The gate can't live in the registry `authorize`: this route's [id] is an EVENT
// id, but resolveAccess's program-scoped checks key off params.id as a PROGRAM
// id (and fixing that touches the CODEOWNERS-gated access-resolvers). We have the
// fetched event here, so the event->program lead/core-vol check is done inline,
// exactly like the original hand-rolled gate. The registry policy + stripping
// remain as defense-in-depth on the staff tiers (admin -> everyones:*, this
// event's lead/core-vol -> their_program_participants:* via per-row scope).
export const GET = handler<{ id: string }>('GET /api/events/[id]', async ({ auth, params }) => {
    const eventId = parseInt(params.id, 10);
    if (isNaN(eventId)) throw badRequest('Invalid event ID');

    // Staff check reads only the program's lead and core volunteers, so a
    // non-staff caller never triggers the roster query and gets the same 404 as
    // for a missing event: the answer never reveals which event ids exist.
    const gate = await prisma.event.findUnique({
        where: { id: eventId },
        select: {
            program: {
                select: {
                    leadMentorId: true,
                    volunteers: { where: { isCore: true }, select: { personId: true } }
                }
            }
        }
    });
    const mayViewEvent = !!gate && auth.type === 'session' && (
        auth.user.isSysadmin ||
        auth.user.isBoardMember ||
        gate.program?.leadMentorId === auth.user.id ||
        (gate.program?.volunteers.some(v => v.personId === auth.user.id) ?? false)
    );
    if (!mayViewEvent) throw notFound('Event not found');

    // Explicit select, not include: whole rows would ship every pii/personal/
    // internal Person and ProgramParticipant column to this event's lead mentors
    // and core volunteers, whose view grants their_program_participants on all
    // three tiers. Ids and the join keys below are not rendered — they are the
    // scope keys scopesHeld() reads to resolve their_program_participants /
    // their_own; drop one and the row strips to nothing for those roles.
    const event = await prisma.event.findUnique({
        where: { id: eventId },
        select: {
            id: true,
            programId: true,
            name: true,
            startAt: true,
            endAt: true,
            attendanceConfirmedAt: true,
            recurringGroupId: true,
            attendanceConfirmedBy: { select: { name: true } },
            program: {
                select: {
                    id: true,
                    name: true,
                    leadMentorId: true,
                    volunteers: {
                        select: {
                            programId: true,
                            personId: true,
                            isCore: true,
                            person: { select: { id: true, name: true, email: true } }
                        }
                    },
                    participants: {
                        where: ENROLLED_PARTICIPANT,
                        select: {
                            programId: true,
                            personId: true,
                            status: true,
                            person: { select: { id: true, name: true, email: true, dateOfBirth: true } }
                        }
                    }
                }
            },
            visits: {
                where: LIVE_VISIT,
                // associatedEventId is the scope key a lead mentor / core volunteer
                // resolves their_program_participants on (Visit has no programId).
                // Unselected, the row fails closed and arrivedAt/departedAt strip
                // away for everyone but sysadmin/board.
                select: { id: true, personId: true, arrivedAt: true, departedAt: true, associatedEventId: true }
            },
            rsvps: {
                select: { eventId: true, personId: true, status: true }
            }
        }
    });

    // The event can be deleted between the staff check and this read.
    if (!event) throw notFound('Event not found');

    if (!event.program) return { Event: event };
    const viewerIsLeader = auth.type === 'session' && !hasAnyRole(auth.user, SYSADMIN_OR_BOARD);
    const today = await orgToday();
    const participants = event.program.participants.map(p => ({ ...p, person: rosterPerson(p.person, viewerIsLeader, today) }));
    const emailWithheldFrom = emailWithheldParticipants(event.program.participants, viewerIsLeader, today);
    const volunteers = event.program.volunteers.map(v => ({ ...v, person: withholdEmail(v.person, emailWithheldFrom) }));
    return { Event: { ...event, program: { ...event.program, volunteers, participants } } };
});

export const PATCH = withAuth({}, async (req: Request, auth, { params }: { params: Promise<{ id: string }> }) => {
    const resolvedParams = await params;
    const eventId = parseInt(resolvedParams.id, 10);
    if (isNaN(eventId)) return apiError("Invalid event ID", 400);
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") return apiError("Invalid JSON", 400);

    try {
        const ctx = await loadEventEditContext(eventId, auth.user);
        // Non-staff get the missing-event 404 before any action or role check.
        if (!ctx || !(ctx.isSysAdminOrBoard || ctx.isLeadMentor || ctx.isCoreVolunteer)) {
            return apiError("Event not found", 404);
        }

        let result: EventEditResult<object>;
        if (body.action === 'confirmAttendance') {
            result = await confirmAttendance(ctx);
        } else if (body.action === 'editTime' || body.action === 'cancel') {
            result = await editEventTime(ctx, body);
        } else if (body.action === 'manualEditAttendance') {
            result = await manualEditAttendance(ctx, body);
        } else {
            return apiError("Invalid action", 400);
        }

        if (!result.ok) {
            const status = REFUSAL_STATUS[result.refusal];
            return result.code
                ? NextResponse.json({ error: result.message, code: result.code }, { status })
                : apiError(result.message, status);
        }
        return NextResponse.json({ success: true, ...result.value });
    } catch (error: unknown) {
        logger.error("Failed to update event:", error);
        await logBackendError(error, "PATCH /api/events/[id]");
        return apiError("Failed to update event", 500);
    }
});

const REFUSAL_STATUS: Record<EventRefusal, number> = {
    invalid: 400,
    forbidden: 403,
    conflict: 409,
};
