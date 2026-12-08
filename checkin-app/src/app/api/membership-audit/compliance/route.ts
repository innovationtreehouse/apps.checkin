import prisma from "@/lib/prisma";
import { orgToday } from "@/lib/appSettings";
import { complianceReport } from "@/lib/membership/compliance/report";
import { logBackendError } from "@/lib/logger";
import { handler, ApiResponseError } from "@/security/handler";

export const dynamic = "force-dynamic";

/** A `YYYY-MM-DD` query value as a Date; absent or unparseable reads as null. */
function parseDayParam(value: string | null): Date | null {
    const day = value ? new Date(value) : null;
    return day && !Number.isNaN(day.getTime()) ? day : null;
}

/** The Board's membership compliance report; `?bgClearedSince=YYYY-MM-DD` narrows its blanket-stamp list. */
export const GET = handler("GET /api/membership-audit/compliance", async ({ req }) => {
    try {
        const today = await orgToday(new Date());
        const bgClearedSince = parseDayParam(new URL(req.url).searchParams.get("bgClearedSince"));
        return { CompliancePage: await complianceReport(prisma, { today, bgClearedSince }) };
    } catch (error) {
        await logBackendError(error, "GET /api/membership-audit/compliance");
        throw new ApiResponseError(500, "Internal Server Error");
    }
});
