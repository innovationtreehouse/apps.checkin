import prisma from "@/lib/prisma";
import { orgToday, resolveDisplayTimezone } from "@/lib/appSettings";
import { dayStartIn, parseDay, type Instant } from "@/lib/time";
import { complianceReport } from "@/lib/membership/compliance/report";
import { canReviewBackgroundChecks } from "@/lib/membership/review";
import { logBackendError } from "@/lib/logger";
import { handler, ApiResponseError } from "@/security/handler";

export const dynamic = "force-dynamic";

/** The moment a `YYYY-MM-DD` query value begins in the org's zone; absent, malformed or not on the calendar reads as null. */
async function parseDayStartParam(value: string | null): Promise<Instant | null> {
    const day = parseDay(value);
    return day ? dayStartIn(day, await resolveDisplayTimezone()) : null;
}

/** The Board's membership compliance report; `?bgClearedSince=YYYY-MM-DD` narrows its blanket-stamp list. */
export const GET = handler("GET /api/membership-audit/compliance", async ({ req, auth }) => {
    try {
        const today = await orgToday(new Date());
        const bgClearedSince = await parseDayStartParam(new URL(req.url).searchParams.get("bgClearedSince"));
        // The caller's own flags: a sysadmin who is also on the Board resolves to the handler role isSysadmin.
        const viewerReviewsChecks = auth.type === "session" && canReviewBackgroundChecks(auth.user);
        return { CompliancePage: await complianceReport(prisma, { today, bgClearedSince, viewerReviewsChecks }) };
    } catch (error) {
        await logBackendError(error, "GET /api/membership-audit/compliance");
        throw new ApiResponseError(500, "Internal Server Error");
    }
});
