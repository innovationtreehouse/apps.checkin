import { NextResponse } from "next/server";
import { logger, logBackendError } from "@/lib/logger";
import prisma from "@/lib/prisma";
import { withAuth } from "@/lib/auth";
import { markContractSigned, setZohoEnvelope, resetSigning, ExternalError } from "@/lib/membership/external";
import { cancelBoardSignature } from "@/lib/membership/cancelSignature";
import { applicantHousehold } from "@/lib/membership/review";
import { hasHouseholdConflict } from "@/lib/conflictOfInterest";
import { apiError } from "@/lib/api-response";
import { mayManageKeyVolunteers } from "@/lib/roles";

export const dynamic = "force-dynamic";

/**
 * POST /api/membership-ops/applications/external — board controls for the EXTERNAL phase.
 *
 * Body: { processId, action, envelopeId?, reason? }
 *   action 'mark-contract'    — manually record the contract as signed (fallback to the Zoho webhook)
 *   action 'set-envelope'     — associate a Zoho signing request id (needs envelopeId)
 *   action 'reset-signing'    — recall the open Zoho request so another lead can sign (needs reason)
 *   action 'cancel-signature' — undo a household agreement signature the Board recorded by hand,
 *                               before the household pays (Board members only, needs reason)
 *
 * A signed contract and a lead's check started advance the application to
 * PENDING_PAYMENT; the background check then reviews in parallel with payment.
 *
 * On a Key Volunteer Agreement, every action but 'reset-signing' is the Board's,
 * or a sysadmin's while no board member exists (mayManageKeyVolunteers).
 */
export const POST = withAuth({ roles: ["isSysadmin", "isBoardMember"] }, async (req, auth) => {
    const actorId = auth.user.id;

    let body: { processId?: number; action?: string; envelopeId?: string; reason?: string };
    try {
        body = await req.json();
    } catch {
        return apiError("Invalid JSON", 400);
    }

    const { processId, action, envelopeId, reason } = body;
    if (!processId || !action) {
        return apiError("processId and action are required", 400);
    }

    // Conflict of interest, guarding EVERY action here — mirrors certifyPaymentPlan
    // and boardResetReview. Marking your own household's contract signed advances the
    // application with no Zoho envelope behind it. No role bypasses this.
    //
    // The guard belongs on the route, not in the service: markContractSigned is also
    // the Zoho webhook's entry point (system actor).
    const process = await prisma.orgMembershipProcess.findUnique({
        where: { id: processId },
        select: { orgMembershipId: true, subjectPersonId: true, kind: true },
    });
    if (!process) return apiError("Application not found", 404);
    if (process.kind === "KEY_VOLUNTEER_AGREEMENT" && action !== "reset-signing" && !(await mayManageKeyVolunteers(prisma, auth.user))) {
        return apiError("Only board members can act on a Key Volunteer Agreement.", 403);
    }
    if (await hasHouseholdConflict(prisma, actorId, await applicantHousehold(prisma, process))) {
        return apiError("You cannot act on your own household's application — someone outside your household must.", 403);
    }

    try {
        switch (action) {
            case "mark-contract":
                return NextResponse.json({ process: await markContractSigned(processId, actorId, true) });
            case "set-envelope":
                if (!envelopeId) return apiError("envelopeId is required", 400);
                return NextResponse.json({ process: await setZohoEnvelope(processId, envelopeId, actorId) });
            case "reset-signing":
                if (!reason?.trim()) return apiError("reason is required", 400);
                return NextResponse.json({ process: await resetSigning(processId, actorId, reason.trim()) });
            case "cancel-signature":
                if (!auth.user.isBoardMember) return apiError("Only a Board member can cancel a recorded signature.", 403);
                if (typeof reason !== "string" || !reason.trim()) return apiError("reason is required", 400);
                return NextResponse.json({ process: await cancelBoardSignature(processId, actorId, reason.trim()) });
            default:
                return apiError(`Unknown action: ${action}`, 400);
        }
    } catch (error) {
        if (error instanceof ExternalError) {
            return NextResponse.json({ error: error.message, code: error.code }, { status: error.code === "not_found" ? 404 : 400 });
        }
        logger.error("Membership external action error:", error);
        await logBackendError(error, "POST /api/membership-ops/applications/external");
        return apiError("Internal Server Error", 500);
    }
});
