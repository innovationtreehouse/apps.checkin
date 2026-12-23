import { NextResponse } from "next/server";
import { withAuth } from "@/lib/auth";
import { logger, logBackendError } from "@/lib/logger";
import { syncContractStatus } from "@/lib/membership/external";
import { apiError } from "@/lib/api-response";

export const dynamic = "force-dynamic";

/**
 * POST /api/membership/contract/sync — applicant-facing "did my signature land?"
 * check, called when the signer returns from embedded signing (?signed=1). Pulls
 * the request status from Zoho and records it signed if complete, so the UI
 * reflects completion immediately instead of waiting on the (scale-to-zero-fragile)
 * Zoho webhook. Returns the current external status.
 */
export const POST = withAuth({}, async (_req, auth) => {
    try {
        const status = await syncContractStatus(auth.user.id);
        return NextResponse.json({ status });
    } catch (error) {
        logger.error(`Contract status sync error: ${error instanceof Error ? error.message : String(error)}`);
        await logBackendError(error, "POST /api/membership/contract/sync");
        return apiError("Internal Server Error", 500);
    }
});
