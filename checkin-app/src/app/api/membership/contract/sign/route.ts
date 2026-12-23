import { NextResponse } from "next/server";
import { withAuth } from "@/lib/auth";
import { logger, logBackendError } from "@/lib/logger";
import { getOrCreateContractSigningUrl, ExternalError } from "@/lib/membership/external";
import { apiError } from "@/lib/api-response";
import { externalErrorResponse } from "@/lib/domainErrorResponse";

export const dynamic = "force-dynamic";

/**
 * POST /api/membership/contract/sign — applicant-facing "Sign your membership
 * agreement" action. Creates the Zoho signing request once (stored on the
 * process) and returns a fresh embedded sign URL to redirect the applicant into.
 */
export const POST = withAuth({}, async (_req, auth) => {
    try {
        const url = await getOrCreateContractSigningUrl(auth.user.id);
        return NextResponse.json({ url });
    } catch (error) {
        if (error instanceof ExternalError) {
            return externalErrorResponse(error);
        }
        logger.error(`Membership contract sign error: ${error instanceof Error ? error.message : String(error)}`);
        await logBackendError(error, "POST /api/membership/contract/sign");
        return apiError("Internal Server Error", 500);
    }
});
