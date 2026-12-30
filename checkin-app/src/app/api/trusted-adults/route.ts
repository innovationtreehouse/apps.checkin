import { NextResponse } from "next/server";
import { logger, logBackendError } from "@/lib/logger";
import { withAuth } from "@/lib/auth";
import { assertHouseholdLead, createTrustedAdult, TrustedAdultError } from "@/lib/trusted-adult/service";
import { apiError } from "@/lib/api-response";
import { trustedAdultErrorResponse } from "@/lib/domainErrorResponse";

export const dynamic = "force-dynamic";

interface Body {
    householdId?: number;
    trustedAdultPersonId?: number | null;
    trustedAdultName?: string;
    trustedAdultPhone?: string;
    trustedAdultEmail?: string;
    familyContext?: string;
}

/**
 * POST /api/trusted-adults — a household lead discloses a trusted adult for their own household.
 */
export const POST = withAuth({}, async (req, auth) => {
    let body: Body;
    try {
        body = await req.json();
    } catch {
        return apiError("Invalid JSON", 400);
    }
    if (!body.trustedAdultName || !body.familyContext) {
        return apiError("trustedAdultName and familyContext are required", 400);
    }

    const householdId = auth.user.householdId;
    if (!householdId || (body.householdId && body.householdId !== householdId)) {
        return apiError("You may only add trusted adults for your own household.", 403);
    }

    try {
        await assertHouseholdLead(householdId, auth.user.id);
        const ta = await createTrustedAdult({
            householdId,
            trustedAdultPersonId: body.trustedAdultPersonId ?? null,
            trustedAdultName: body.trustedAdultName,
            trustedAdultPhone: body.trustedAdultPhone,
            trustedAdultEmail: body.trustedAdultEmail,
            familyContext: body.familyContext,
            origin: "SELF_DISCLOSED",
            disclosedById: auth.user.id,
        });
        return NextResponse.json({ id: ta.id }, { status: 201 });
    } catch (error) {
        if (error instanceof TrustedAdultError) {
            return trustedAdultErrorResponse(error);
        }
        logger.error("Trusted adult create error:", error);
        await logBackendError(error, "POST /api/trusted-adults");
        return apiError("Internal Server Error", 500);
    }
});
