import { handler, badRequest, unauthorized } from "@/security/handler";
import { listApplicationsWithNoYear, offeredYears, setApplicationYear } from "@/lib/membership/applicationsWithNoYear";

export const dynamic = "force-dynamic";

/**
 * GET /api/membership-ops/applications-with-no-year — the Board's list of paid joining
 * applications and renewals with no appliesToYear, and the years it may set on one.
 * Responds `{ OrgMembershipProcess, MembershipYearVariant }`.
 */
export const GET = handler("GET /api/membership-ops/applications-with-no-year", async () => {
    const [rows, years] = await Promise.all([listApplicationsWithNoYear(), offeredYears(new Date())]);
    return { OrgMembershipProcess: rows, MembershipYearVariant: years.map((membershipYear) => ({ membershipYear })) };
});

/**
 * POST /api/membership-ops/applications-with-no-year — the Board sets the year on one
 * listed application. Body: { processId, year }. Responds with its id and appliesToYear.
 */
export const POST = handler("POST /api/membership-ops/applications-with-no-year", async ({ req, auth }) => {
    if (auth.type !== "session") throw unauthorized();

    let body: { processId?: unknown; year?: unknown };
    try {
        body = await req.json();
    } catch {
        throw badRequest("Invalid JSON");
    }
    const { processId, year } = body;
    if (!Number.isSafeInteger(processId) || typeof processId !== "number" || processId <= 0) throw badRequest("processId must be a whole number.");
    if (!Number.isSafeInteger(year) || typeof year !== "number") throw badRequest("Choose the membership year this payment is for.");

    return { OrgMembershipProcess: await setApplicationYear(processId, year, auth.user.id, new Date()) };
});
