import { NextResponse } from "next/server";
import { logger, logBackendError } from "@/lib/logger";
import { withAuth } from "@/lib/auth";
import { isPrismaError } from "@/lib/prismaUniqueViolation";
import { ProgramCapacityError, ProgramOffSaleError } from "@/lib/program/capacity";
import { apiError } from "@/lib/api-response";
import { isComponentHttpError, parseId, ServiceError } from "@checkin/component-kit";
import { isEnrollmentBasis } from "@/lib/programs/enrollByHand";
import { ALREADY_ENROLLED, enrollParticipant, exitParticipant, PROGRAM_FULL, type Refusal } from "@/lib/programs/participantEnrollment";
import { REMOVAL_REASON_MAX_LEN } from "@/lib/programs/rules/removalReason";
import { parsePersonId, readObjectBody } from "@/app/api/programs/[id]/requestBody";

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === 'string');

function refusalResponse({ refused: { status, error, requiresOverride, limits } }: Refusal) {
    return requiresOverride
        ? NextResponse.json({ error, requiresOverride, limits }, { status })
        : apiError(error, status);
}

export const POST = withAuth({}, async (req, auth, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params;

    try {
        const programId = parseId(id, "program ID");

        const body = await readObjectBody(req);
        const personId = parsePersonId(body.personId);

        // A basis asks to enroll by hand: no store payment, recording what the place stands for.
        const basis = body.basis ?? null;
        if (basis !== null && !isEnrollmentBasis(basis)) {
            return apiError("basis must be OUTSIDE_PAYMENT, MATCHED_ORDER or COMP", 400);
        }
        const orderId = typeof body.shopifyOrderId === 'string' ? body.shopifyOrderId.trim() : '';
        if ((basis === 'MATCHED_ORDER') !== (orderId !== '') || (orderId && !/^\d+$/.test(orderId))) {
            return apiError("A matched store order needs its numeric order id, and only a matched order takes one.", 400);
        }
        const note = typeof body.note === 'string' ? body.note.trim() : '';

        // The limits an override was confirmed for; one not named here is asked about, never skipped.
        const acknowledgedLimits = body.acknowledgedLimits;
        if (acknowledgedLimits !== undefined && !isStringArray(acknowledgedLimits)) {
            return apiError("acknowledgedLimits must be a list of limit codes", 400);
        }

        const outcome = await enrollParticipant(programId, personId, { basis, orderId, note, override: body.override === true, acknowledgedLimits }, auth.user);
        if ('refused' in outcome) return refusalResponse(outcome);
        return NextResponse.json({ success: true, ...outcome });
    } catch (error) {
        if (isComponentHttpError(error)) {
            return apiError(error.message, error.status);
        }
        if (error instanceof ProgramCapacityError) {
            return NextResponse.json({ error: PROGRAM_FULL, requiresOverride: true }, { status: 400 });
        }
        if (error instanceof ProgramOffSaleError) {
            return NextResponse.json({ error: error.message, requiresOverride: true }, { status: 400 });
        }
        if (error instanceof ServiceError) {
            return apiError(error.message, error.status);
        }
        // P2002 = unique violation on the @@id([programId, personId]) PK.
        // Benign double-submit (UI double-click) re-enrolls the same participant;
        // return 409 instead of a 500.
        if (isPrismaError(error, 'P2002')) {
            return apiError(ALREADY_ENROLLED, 409);
        }
        logger.error("Enrollment creation error:", error);
        await logBackendError(error, "POST /api/programs/[id]/participants");
        return apiError("Failed to enroll participant", 500);
    }
});

export const DELETE = withAuth({}, async (req, auth, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params;

    try {
        const programId = parseId(id, "program ID");

        const body = await readObjectBody(req);
        const personId = parsePersonId(body.personId);
        const reason = typeof body.reason === 'string' ? body.reason.trim() : '';

        if (reason.length > REMOVAL_REASON_MAX_LEN) {
            return apiError(`reason must be ${REMOVAL_REASON_MAX_LEN} characters or fewer`, 400);
        }
        if (body.mode !== undefined && body.mode !== 'remove' && body.mode !== 'withdraw') {
            return apiError("mode must be 'remove' or 'withdraw'", 400);
        }
        const mode = body.mode === 'remove' || body.mode === 'withdraw' ? body.mode : undefined;

        const outcome = await exitParticipant(programId, personId, { reason, mode }, auth.user);
        if ('refused' in outcome) return refusalResponse(outcome);
        return NextResponse.json({ success: true, ...outcome });
    } catch (error) {
        if (isComponentHttpError(error)) {
            return apiError(error.message, error.status);
        }
        // P2025 = row to delete not found. Benign double-submit (participant
        // already un-enrolled); idempotent 200 instead of a 500.
        if (isPrismaError(error, 'P2025')) {
            return NextResponse.json({ success: true, idempotent: true });
        }
        logger.error("Enrollment deletion error:", error);
        await logBackendError(error, "DELETE /api/programs/[id]/participants");
        return apiError("Failed to remove participant", 500);
    }
});
