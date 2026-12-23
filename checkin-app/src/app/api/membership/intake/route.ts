import { NextResponse } from "next/server";
import { withAuth } from "@/lib/auth";
import { apiError } from "@/lib/api-response";
import { logBackendError } from "@/lib/logger";
import { saveIntake } from "@/lib/membership/intake";
import { intakeErrorResponse } from "@/lib/membership/intakeResponse";

export const dynamic = "force-dynamic";

// PATCH /api/membership/intake — save (partial) intake form data. Resumable.
export const PATCH = withAuth({}, async (req, auth) => {
    try {
        const body = await req.json().catch(() => null);
        if (!body || typeof body !== "object") return apiError("Invalid JSON", 400);
        const { state, rejections, warning } = await saveIntake(auth.user.id, body);
        return NextResponse.json({ state, rejections, warning });
    } catch (error) {
        const response = intakeErrorResponse(error, "Membership intake save error");
        if (response.status === 500) await logBackendError(error, "PATCH /api/membership/intake");
        return response;
    }
});
