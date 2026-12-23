/**
 * @jest-environment node
 *
 * An unexpected failure in a route that answers its own 500 reaches the error log the Board
 * reads on System Status, once and under the route's name, and is printed to the server's
 * console. An expected refusal, a body that is not JSON included, is not recorded.
 */
import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import { config } from "@/lib/config";
import { logBackendError } from "@/lib/logger";
import { grantableYears } from "@/lib/programYear";
import { APP_TIMEZONE, calendarDayIn } from "@/lib/time";
import * as devBgConsentComplete from "@/app/api/dev/bg-consent/complete/route";
import * as eventsId from "@/app/api/events/[id]/route";
import * as eventsIdRsvp from "@/app/api/events/[id]/rsvp/route";
import * as eventsMine from "@/app/api/events/mine/route";
import * as events from "@/app/api/events/route";
import * as facilityTrends from "@/app/api/facility/trends/route";
import * as facilityVisits from "@/app/api/facility/visits/route";
import * as financeOpsMembershipPaymentPlansRefuse from "@/app/api/finance-ops/membership-payment-plans/refuse/route";
import * as financeOpsMembershipPaymentPlans from "@/app/api/finance-ops/membership-payment-plans/route";
import * as financeOpsPaymentPlansManualHold from "@/app/api/finance-ops/payment-plans/manual-hold/route";
import * as financeOpsPaymentPlansRefuse from "@/app/api/finance-ops/payment-plans/refuse/route";
import * as financeOpsPaymentPlans from "@/app/api/finance-ops/payment-plans/route";
import * as financeOpsPaymentsId from "@/app/api/finance-ops/payments/[id]/route";
import * as financeOpsPaymentsReconcile from "@/app/api/finance-ops/payments/reconcile/route";
import * as financeOpsSReadMatchAudit from "@/app/api/finance-ops/s-read/match-audit/route";
import * as financeOpsSReadMatchAuditTrack from "@/app/api/finance-ops/s-read/match-audit/track/route";
import * as financeOpsSReadSync from "@/app/api/finance-ops/s-read/sync/route";
import * as financeOpsSReadSyncStatus from "@/app/api/finance-ops/s-read/sync/status/route";
import * as kioskdisplayCertifications from "@/app/api/kioskdisplay/certifications/route";
import * as membershipAuditPersonBg from "@/app/api/membership-audit/person-bg/route";
import * as membershipAuditUnclaimedHouseholds from "@/app/api/membership-audit/unclaimed-households/route";
import * as membershipOpsApplicationsArchive from "@/app/api/membership-ops/applications/archive/route";
import * as membershipOpsApplicationsCertifyPayment from "@/app/api/membership-ops/applications/certify-payment/route";
import * as membershipOpsApplicationsExternal from "@/app/api/membership-ops/applications/external/route";
import * as membershipOpsApplicationsReviewOverride from "@/app/api/membership-ops/applications/review-override/route";
import * as membershipOpsApplicationsUnarchive from "@/app/api/membership-ops/applications/unarchive/route";
import * as membershipOpsPeopleId from "@/app/api/membership-ops/people/[id]/route";
import * as membershipOpsPeopleMergeAnalyze from "@/app/api/membership-ops/people/merge/analyze/route";
import * as membership from "@/app/api/membership/route";
import * as membershipIntake from "@/app/api/membership/intake/route";
import * as membershipIntakeSubmit from "@/app/api/membership/intake/submit/route";
import * as membershipContractSign from "@/app/api/membership/contract/sign/route";
import * as membershipContractSync from "@/app/api/membership/contract/sync/route";
import * as membershipPayment from "@/app/api/membership/payment/route";
import * as membershipRenew from "@/app/api/membership/renew/route";
import * as membershipRequestPaymentPlan from "@/app/api/membership/request-payment-plan/route";
import * as membershipReviews from "@/app/api/membership/reviews/route";
import * as peopleSearch from "@/app/api/people/search/route";
import * as profileOnboardingStatus from "@/app/api/profile/onboarding-status/route";
import * as profileOnboarding from "@/app/api/profile/onboarding/route";
import * as profile from "@/app/api/profile/route";
import * as programsIdParticipants from "@/app/api/programs/[id]/participants/route";
import * as programsIdRequestPaymentPlan from "@/app/api/programs/[id]/request-payment-plan/route";
import * as programsIdVolunteers from "@/app/api/programs/[id]/volunteers/route";
import * as programsMine from "@/app/api/programs/mine/route";
import * as safetyTrustedAdultsDecision from "@/app/api/safety/trusted-adults/decision/route";
import * as safetyTrustedAdultsOverride from "@/app/api/safety/trusted-adults/override/route";
import * as systemStatusAuditLog from "@/app/api/system-status/audit-log/route";
import * as systemStatusHealth from "@/app/api/system-status/health/route";
import * as systemStatusLifecycle from "@/app/api/system-status/lifecycle/route";
import * as systemStatusLinksId from "@/app/api/system-status/links/[id]/route";
import * as trustedAdultsIdHide from "@/app/api/trusted-adults/[id]/hide/route";
import * as trustedAdultsIdRenew from "@/app/api/trusted-adults/[id]/renew/route";
import * as trustedAdultsIdResubmit from "@/app/api/trusted-adults/[id]/resubmit/route";
import * as trustedAdultsIdWithdraw from "@/app/api/trusted-adults/[id]/withdraw/route";
import * as trustedAdults from "@/app/api/trusted-adults/route";

const mockFailure = new Error("database went away");
/** The reads that answer in the running test, keyed "model.method". Every other database call fails. */
let mockReads: Record<string, unknown> = {};

jest.mock("@/lib/prisma", () => {
    const fail = () => Promise.reject(mockFailure);
    const model = (name: string) => new Proxy({}, {
        get: (_target, method) => () => {
            const read = `${name}.${String(method)}`;
            return read in mockReads ? Promise.resolve(mockReads[read]) : fail();
        },
    });
    return {
        __esModule: true,
        default: new Proxy({}, { get: (_target, prop) => (String(prop).startsWith("$") ? fail : model(String(prop))) }),
    };
});
jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/logger", () => ({ ...jest.requireActual("@/lib/logger"), logBackendError: jest.fn() }));
// Admission reads the database before a handler() route's own code runs; here every caller is admitted.
jest.mock("@/security/access-resolvers", () => ({
    ...jest.requireActual("@/security/access-resolvers"),
    buildCallerContext: () => Promise.resolve({}),
    resolveAccess: () => Promise.resolve({ allowed: true }),
    callerHoldsRole: () => true,
}));
jest.mock("@/lib/shopifyRead/client", () => ({
    isConfigured: () => true,
    lineVariantStats: () => Promise.reject(mockFailure),
    latestSyncRun: () => Promise.reject(mockFailure),
    syncStatus: () => Promise.reject(mockFailure),
}));
jest.mock("@/lib/finance/reconcile", () => ({ runReconcile: () => Promise.reject(mockFailure) }));

const ME = 5;
const OTHER = 6;
const YEAR_BOUNDARY = new Date("2020-09-01T00:00:00Z");
const GRANTABLE_YEAR = grantableYears(YEAR_BOUNDARY, calendarDayIn(new Date(), APP_TIMEZONE))[0].year;

type RouteCase = {
    route: string;
    handler: (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => Promise<Response>;
    body?: unknown;
    query?: string;
    /** What the route reads before the code that can fail. */
    reads?: Record<string, unknown>;
};

const ROUTES: RouteCase[] = [
    { route: "POST /api/dev/bg-consent/complete", handler: devBgConsentComplete.POST },
    { route: "PATCH /api/events/[id]", handler: eventsId.PATCH, body: { action: "cancel" } },
    { route: "PATCH /api/events/[id]/rsvp", handler: eventsIdRsvp.PATCH, body: { status: "ATTENDING" } },
    { route: "GET /api/events/mine", handler: eventsMine.GET },
    { route: "POST /api/events", handler: events.POST, body: { name: "Open shop", startDate: "2026-06-01", startTime: "10:00", endTime: "11:00" } },
    { route: "GET /api/facility/trends", handler: facilityTrends.GET },
    { route: "PATCH /api/facility/visits", handler: facilityVisits.PATCH, body: { visitId: 1 } },
    { route: "DELETE /api/facility/visits", handler: facilityVisits.DELETE, body: { visitId: 1 } },
    { route: "POST /api/finance-ops/membership-payment-plans/refuse", handler: financeOpsMembershipPaymentPlansRefuse.POST, body: { processId: 4 } },
    { route: "POST /api/finance-ops/membership-payment-plans", handler: financeOpsMembershipPaymentPlans.POST, body: { processId: 4, reason: "Paid by check" } },
    { route: "POST /api/finance-ops/payment-plans/manual-hold", handler: financeOpsPaymentPlansManualHold.POST, body: { programId: 3, personId: OTHER } },
    { route: "POST /api/finance-ops/payment-plans/refuse", handler: financeOpsPaymentPlansRefuse.POST, body: { programId: 3, personId: OTHER } },
    { route: "POST /api/finance-ops/payment-plans", handler: financeOpsPaymentPlans.POST, body: { programId: 3, personId: OTHER } },
    { route: "PATCH /api/finance-ops/payments/[id]", handler: financeOpsPaymentsId.PATCH, body: { action: "claim" } },
    { route: "POST /api/finance-ops/payments/reconcile", handler: financeOpsPaymentsReconcile.POST },
    { route: "GET /api/finance-ops/s-read/match-audit", handler: financeOpsSReadMatchAudit.GET },
    { route: "POST /api/finance-ops/s-read/match-audit/track", handler: financeOpsSReadMatchAuditTrack.POST, body: { kind: "membership", processId: 4 } },
    { route: "POST /api/finance-ops/s-read/sync", handler: financeOpsSReadSync.POST },
    { route: "GET /api/finance-ops/s-read/sync", handler: financeOpsSReadSync.GET },
    { route: "GET /api/finance-ops/s-read/sync/status", handler: financeOpsSReadSyncStatus.GET },
    { route: "GET /api/kioskdisplay/certifications", handler: kioskdisplayCertifications.GET },
    { route: "POST /api/membership-audit/person-bg", handler: membershipAuditPersonBg.POST, body: { personId: OTHER } },
    { route: "GET /api/membership-audit/unclaimed-households", handler: membershipAuditUnclaimedHouseholds.GET },
    { route: "POST /api/membership-ops/applications/archive", handler: membershipOpsApplicationsArchive.POST, body: { processId: 4 } },
    { route: "POST /api/membership-ops/applications/certify-payment", handler: membershipOpsApplicationsCertifyPayment.POST, body: { processId: 4, reason: "Paid by check", year: GRANTABLE_YEAR }, reads: { "boardSettings.findUnique": { orgMembershipYearBoundary: YEAR_BOUNDARY } } },
    { route: "POST /api/membership-ops/applications/external", handler: membershipOpsApplicationsExternal.POST, body: { processId: 4, action: "set-envelope", envelopeId: "envelope-1" }, reads: { "orgMembershipProcess.findUnique": { kind: "INITIAL", orgMembershipId: null, subjectPersonId: null } } },
    { route: "POST /api/membership-ops/applications/review-override", handler: membershipOpsApplicationsReviewOverride.POST, body: { processId: 4, action: "reset", reason: "Wrong decision" } },
    { route: "POST /api/membership-ops/applications/unarchive", handler: membershipOpsApplicationsUnarchive.POST, body: { processId: 4 } },
    { route: "PUT /api/membership-ops/people/[id]", handler: membershipOpsPeopleId.PUT, body: { name: "New Name" } },
    { route: "GET /api/membership-ops/people/merge/analyze", handler: membershipOpsPeopleMergeAnalyze.GET, query: "?a=5&b=6" },
    { route: "POST /api/membership", handler: membership.POST },
    { route: "PATCH /api/membership/intake", handler: membershipIntake.PATCH, body: {} },
    { route: "POST /api/membership/intake/submit", handler: membershipIntakeSubmit.POST },
    { route: "POST /api/membership/contract/sign", handler: membershipContractSign.POST },
    { route: "POST /api/membership/contract/sync", handler: membershipContractSync.POST },
    { route: "GET /api/membership/payment", handler: membershipPayment.GET },
    { route: "POST /api/membership/renew", handler: membershipRenew.POST, body: {} },
    { route: "POST /api/membership/request-payment-plan", handler: membershipRequestPaymentPlan.POST, body: { processId: 4 } },
    { route: "POST /api/membership/reviews", handler: membershipReviews.POST, body: { processId: 4, result: "APPROVE" } },
    { route: "GET /api/people/search", handler: peopleSearch.GET },
    { route: "GET /api/profile/onboarding-status", handler: profileOnboardingStatus.GET },
    { route: "POST /api/profile/onboarding", handler: profileOnboarding.POST, body: { phone: "555-555-2000" } },
    { route: "PATCH /api/profile", handler: profile.PATCH, body: { nickname: "Sam" } },
    { route: "POST /api/programs/[id]/participants", handler: programsIdParticipants.POST, body: { personId: OTHER } },
    { route: "DELETE /api/programs/[id]/participants", handler: programsIdParticipants.DELETE, body: { personId: OTHER } },
    { route: "POST /api/programs/[id]/request-payment-plan", handler: programsIdRequestPaymentPlan.POST, body: { personId: OTHER } },
    { route: "POST /api/programs/[id]/volunteers", handler: programsIdVolunteers.POST, body: { personId: OTHER } },
    { route: "DELETE /api/programs/[id]/volunteers", handler: programsIdVolunteers.DELETE, body: { personId: OTHER } },
    { route: "PATCH /api/programs/[id]/volunteers", handler: programsIdVolunteers.PATCH, body: { personId: OTHER, isCore: true } },
    { route: "GET /api/programs/mine", handler: programsMine.GET },
    { route: "POST /api/safety/trusted-adults/decision", handler: safetyTrustedAdultsDecision.POST, body: { reviewId: 4, decision: "DENY" } },
    { route: "POST /api/safety/trusted-adults/override", handler: safetyTrustedAdultsOverride.POST, body: { reviewId: 4, action: "revoke" } },
    { route: "GET /api/system-status/audit-log", handler: systemStatusAuditLog.GET },
    { route: "GET /api/system-status/health", handler: systemStatusHealth.GET },
    { route: "GET /api/system-status/lifecycle", handler: systemStatusLifecycle.GET },
    { route: "PATCH /api/system-status/links/[id]", handler: systemStatusLinksId.PATCH, body: { resolved: true } },
    { route: "POST /api/trusted-adults/[id]/hide", handler: trustedAdultsIdHide.POST },
    { route: "POST /api/trusted-adults/[id]/renew", handler: trustedAdultsIdRenew.POST },
    { route: "POST /api/trusted-adults/[id]/resubmit", handler: trustedAdultsIdResubmit.POST, body: { trustedAdultName: "Aunt May", trustedAdultPhone: "555-555-2000", familyContext: "May pick up" } },
    { route: "POST /api/trusted-adults/[id]/withdraw", handler: trustedAdultsIdWithdraw.POST, body: {} },
    { route: "POST /api/trusted-adults", handler: trustedAdults.POST, body: { trustedAdultName: "Aunt May", familyContext: "May pick up" } },
];

const REFUSALS: { route: string; status: number; reads?: Record<string, unknown>; query?: string }[] = [
    { route: "POST /api/membership", status: 400, reads: { "person.findUnique": null } },
    { route: "PATCH /api/membership/intake", status: 400, reads: { "person.findUnique": null } },
    { route: "POST /api/membership/intake/submit", status: 400, reads: { "person.findUnique": null } },
    { route: "POST /api/membership/contract/sign", status: 404, reads: { "person.findUnique": null } },
    { route: "GET /api/profile/onboarding-status", status: 404, reads: { "person.findUnique": null } },
    { route: "GET /api/facility/trends", status: 400, query: "?period=decade" },
    { route: "PATCH /api/events/[id]", status: 404, reads: { "event.findUnique": null } },
    { route: "POST /api/membership-ops/applications/archive", status: 404, reads: { "orgMembershipProcess.findUnique": null } },
    { route: "POST /api/trusted-adults/[id]/hide", status: 404, reads: { "trustedAdult.findUnique": null } },
];

const NOT_JSON = [
    "PATCH /api/events/[id]",
    "PATCH /api/events/[id]/rsvp",
    "POST /api/events",
    "PATCH /api/facility/visits",
    "DELETE /api/facility/visits",
    "POST /api/finance-ops/membership-payment-plans",
    "POST /api/finance-ops/payment-plans/manual-hold",
    "POST /api/finance-ops/payment-plans/refuse",
    "POST /api/finance-ops/payment-plans",
    "PUT /api/membership-ops/people/[id]",
    "PATCH /api/membership/intake",
    "POST /api/membership/request-payment-plan",
    "POST /api/profile/onboarding",
    "PATCH /api/profile",
];

function routeCaseFor(route: string): RouteCase {
    const routeCase = ROUTES.find((r) => r.route === route);
    if (!routeCase) throw new Error(`${route} is not in ROUTES`);
    return routeCase;
}

function call({ route, handler, body, query = "", reads = {} }: RouteCase, rawBody = JSON.stringify(body)): Promise<Response> {
    mockReads = reads;
    const [method, path] = route.split(" ");
    const url = `http://localhost${path.replace("[id]", "3")}${query}`;
    const request = new Request(url, { method, body: rawBody });
    return handler(Object.assign(request, { nextUrl: new URL(url) }) as unknown as NextRequest, { params: Promise.resolve({ id: "3" }) });
}

const triggerFunction = process.env.S_READ_TRIGGER_FUNCTION;
let printed: jest.SpyInstance;

beforeEach(() => {
    jest.clearAllMocks();
    process.env.S_READ_TRIGGER_FUNCTION = "test-trigger";
    printed = jest.spyOn(console, "error").mockImplementation(() => {});
    jest.spyOn(config, "bgMockActive").mockReturnValue(true);
    jest.spyOn(config, "zohoAvailable").mockReturnValue(true);
    (getServerSession as jest.Mock).mockResolvedValue({
        user: { id: ME, householdId: 7, householdLead: true, isSysadmin: true, isBoardMember: true, isFinance: true },
    });
});

afterEach(() => jest.restoreAllMocks());

afterAll(() => {
    if (triggerFunction === undefined) delete process.env.S_READ_TRIGGER_FUNCTION;
    else process.env.S_READ_TRIGGER_FUNCTION = triggerFunction;
});

it.each(ROUTES)("$route records an unexpected failure once, under its own name", async (routeCase) => {
    const res = await call(routeCase);
    expect(res.status).toBe(500);
    expect((logBackendError as jest.Mock).mock.calls).toEqual([[mockFailure, routeCase.route]]);
    const lines = printed.mock.calls.map((args) => args.map(String).join(" "));
    expect(lines).toContainEqual(expect.stringContaining(mockFailure.message));
});

it.each(REFUSALS)("$route does not record a refusal", async ({ route, status, reads, query }) => {
    const res = await call({ ...routeCaseFor(route), reads, query });
    expect(res.status).toBe(status);
    expect(logBackendError).not.toHaveBeenCalled();
});

it.each(NOT_JSON)("%s answers 400 to a body that is not JSON, and does not record it", async (route) => {
    const res = await call(routeCaseFor(route), "Jane Doe");
    expect(res.status).toBe(400);
    expect(logBackendError).not.toHaveBeenCalled();
});
