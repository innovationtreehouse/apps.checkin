import { NextResponse } from "next/server";
import { logger, logBackendError } from "@/lib/logger";
import { withAuth } from "@/lib/auth";
import { hideTrustedAdult, TrustedAdultError } from "@/lib/trusted-adult/service";
import { apiError } from "@/lib/api-response";
import { trustedAdultErrorResponse } from "@/lib/domainErrorResponse";

export const dynamic = "force-dynamic";

/**
 * POST /api/trusted-adults/[id]/hide — household lead permanently hides a
 * withdrawn trusted adult from their own view. The row is kept; /mine filters it.
 */
export const POST = withAuth({}, async (req, auth) => {
    const id = parseInt(req.nextUrl.pathname.split("/").at(-2) ?? "", 10);
    if (isNaN(id)) return apiError("Invalid id", 400);
    try {
        await hideTrustedAdult(id, auth.user.id);
        return NextResponse.json({ ok: true });
    } catch (error) {
        if (error instanceof TrustedAdultError) {
            return trustedAdultErrorResponse(error);
        }
        logger.error("Trusted adult hide error:", error);
        await logBackendError(error, "POST /api/trusted-adults/[id]/hide");
        return apiError("Internal Server Error", 500);
    }
});
