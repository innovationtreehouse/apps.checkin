import { NextResponse } from "next/server";
import { withAuth } from "@/lib/auth";
import { logBackendError } from "@/lib/logger";
import { getIntakeState, saveIntake } from "@/lib/membership/intake";
import { intakeApiError, intakeErrorResponse } from "@/lib/membership/intakeResponse";
import { handler, unauthorized } from "@/security/handler";

export const dynamic = "force-dynamic";

/**
 * Program-context household intake. Lets an auth-first program registrant fill
 * the household details (address, emergency contact, primary parent, children)
 * that the enroll step needs, when they arrive with a fresh single-person
 * household.
 *
 * Deliberately PROCESS-FREE: it calls the membership intake service's
 * getIntakeState / saveIntake WITHOUT opening or advancing an
 * OrgMembershipProcess (that's startIntake / submitIntake — membership only).
 * Enrolling in one workshop is not a membership application. saveIntake itself
 * scopes every write to the caller's own household and requires household
 * leadership, so no extra authorization is needed here beyond a session.
 */

// GET /api/household/intake — prefill the intake form for the caller's household.
export const GET = handler('GET /api/household/intake', async ({ auth }) => {
    if (auth.type !== 'session') throw unauthorized();
    try {
        return { IntakeState: await getIntakeState(auth.user.id) };
    } catch (error) {
        throw intakeApiError(error);
    }
});

// POST /api/household/intake — save (partial) intake data. Resumable; never deletes.
export const POST = withAuth({}, async (req, auth) => {
    try {
        const body = await req.json();
        const { state, rejections, warning } = await saveIntake(auth.user.id, body);
        return NextResponse.json({ state, rejections, warning });
    } catch (error) {
        const response = intakeErrorResponse(error, "Household intake save error");
        if (response.status === 500) await logBackendError(error, "POST /api/household/intake");
        return response;
    }
});
