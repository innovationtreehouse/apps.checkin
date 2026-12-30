import { NextResponse } from "next/server";
import { withAuth } from "@/lib/auth";
import { logBackendError } from "@/lib/logger";
import { submitIntake, getIntakeState } from "@/lib/membership/intake";
import { intakeErrorResponse } from "@/lib/membership/intakeResponse";

export const dynamic = "force-dynamic";

// POST /api/membership/intake/submit — validate + advance INTAKE -> EXTERNAL.
export const POST = withAuth({}, async (_req, auth) => {
    try {
        await submitIntake(auth.user.id);
        const state = await getIntakeState(auth.user.id);
        return NextResponse.json({ state });
    } catch (error) {
        const response = intakeErrorResponse(error, "Membership intake submit error");
        if (response.status === 500) await logBackendError(error, "POST /api/membership/intake/submit");
        return response;
    }
});
