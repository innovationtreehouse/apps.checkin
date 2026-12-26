import { NextResponse } from "next/server";
import { logger, logBackendError } from "@/lib/logger";
import { withAuth } from "@/lib/auth";
import { apiError } from "@/lib/api-response";
import { scanLifecycleViolations, withAcknowledgements, withApplications } from "@/lib/lifecycleDrift";

/**
 * System Status "Lifecycle" data source: the current
 * off-diagram applications and the application-track, signing and payment findings,
 * each with its tier, computed live from the same scan the reconciler cron uses —
 * so the board sees drift without waiting for the nightly run. Each row carries its acknowledgement from the Problems list
 * (who dismissed it, when, the note), or null, and the applications it is about, each with its household's name.
 * Read-only; no predicate is re-derived here.
 */
export const GET = withAuth(
    { roles: ["isSysadmin", "isBoardMember"] },
    async () => {
        try {
            const { violations, scanned } = await scanLifecycleViolations();
            return NextResponse.json({ violations: await withApplications(await withAcknowledgements(violations)), scanned });
        } catch (error) {
            logger.error("Failed to scan lifecycle violations:", error);
            await logBackendError(error, "GET /api/system-status/lifecycle");
            return apiError("Internal Server Error", 500);
        }
    },
);
