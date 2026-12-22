import { handler, ApiResponseError, badRequest, unauthorized } from "@/security/handler";
import { REVIEW_ERROR_STATUS } from "@/lib/membership/reviewErrorStatus";
import { ReviewError } from "@/lib/membership/review";
import { recordRefund } from "@/lib/membership/refund";

export const dynamic = "force-dynamic";

/**
 * POST /api/membership-ops/applications/refund — board records a membership refund
 * already made in Shopify. Body: { processId, reason }. The application lands in the
 * step `REFUND_LANDS_IN` names (lib/membership/lifecycle.ts), unpaid, or closes when
 * its household is DENIED.
 * Responds with the application's id and new status only.
 */
export const POST = handler("POST /api/membership-ops/applications/refund", async ({ req, auth }) => {
    if (auth.type !== "session") throw unauthorized();

    let body: { processId?: number; reason?: string };
    try {
        body = await req.json();
    } catch {
        throw badRequest("Invalid JSON");
    }
    const reason = body.reason?.trim();
    if (!body.processId || !reason) throw badRequest("processId and reason are required");

    try {
        const { status } = await recordRefund(body.processId, auth.user.id, reason);
        return { OrgMembershipProcess: { id: body.processId, status } };
    } catch (error) {
        if (error instanceof ReviewError) {
            throw new ApiResponseError(REVIEW_ERROR_STATUS[error.code], error.message);
        }
        throw error;
    }
});
