import { NextResponse } from "next/server";
import { withAuth } from "@/lib/auth";
import { logBackendError } from "@/lib/logger";
import { getIntakeState, startIntake } from "@/lib/membership/intake";
import { intakeApiError, intakeErrorResponse } from "@/lib/membership/intakeResponse";
import { handler, unauthorized } from "@/security/handler";

export const dynamic = "force-dynamic";

// GET /api/membership — the caller's current application state, prefilled.
export const GET = handler('GET /api/membership', async ({ auth }) => {
    if (auth.type !== 'session') throw unauthorized();
    try {
        return { IntakeState: await getIntakeState(auth.user.id) };
    } catch (error) {
        throw intakeApiError(error);
    }
});

// POST /api/membership — begin (or resume) an application. Returns the same
// state shape as GET — deliberately NOT the raw OrgMembershipProcess row from
// startIntake: on resume that row carries internal-tier fields (zoho
// envelope/action ids, shopify ids, stage timestamps) no household caller
// needs; state.process is the {id, kind, status} the UI reads.
export const POST = withAuth({}, async (_req, auth) => {
    try {
        await startIntake(auth.user.id);
        const state = await getIntakeState(auth.user.id);
        return NextResponse.json({ state }, { status: 201 });
    } catch (error) {
        const response = intakeErrorResponse(error, "Membership route error");
        if (response.status === 500) await logBackendError(error, "POST /api/membership");
        return response;
    }
});
