import prisma from "@/lib/prisma";
import { orgToday, resolveDisplayTimezone } from "@/lib/appSettings";
import { dayStartIn, parseDay, type Instant } from "@/lib/time";
import { resolveActorHouseholdId } from "@/lib/conflictOfInterest";
import { complianceReport, withoutDisputesOf } from "@/lib/membership/compliance/report";
import { logBackendError } from "@/lib/logger";
import { handler, ApiResponseError } from "@/security/handler";

export const dynamic = "force-dynamic";

/** The moment a `YYYY-MM-DD` query value begins in the org's zone; absent, malformed or not on the calendar reads as null. */
async function parseDayStartParam(value: string | null): Promise<Instant | null> {
    const day = parseDay(value);
    return day ? dayStartIn(day, await resolveDisplayTimezone()) : null;
}

/**
 * The Board's membership compliance report, without disputes about the viewer's own
 * household; `?bgClearedSince=YYYY-MM-DD` narrows its blanket-stamp list.
 */
export const GET = handler("GET /api/membership-audit/compliance", async ({ req, auth }) => {
    try {
        const today = await orgToday(new Date());
        const bgClearedSince = await parseDayStartParam(new URL(req.url).searchParams.get("bgClearedSince"));
        const report = await complianceReport(prisma, { today, bgClearedSince });
        return { CompliancePage: withoutDisputesOf(report, await resolveActorHouseholdId(prisma, auth.type === "session" ? auth.user.id : null)) };
    } catch (error) {
        await logBackendError(error, "GET /api/membership-audit/compliance");
        throw new ApiResponseError(500, "Internal Server Error");
    }
});
