/**
 * @jest-environment node
 *
 * The compliance GET through handler(): sysadmin and board receive every field the
 * compliance page reads, a caller outside the gate is refused before the report runs,
 * a failed report is logged, and `bgClearedSince` reaches the report as
 * the moment that day begins in the org's zone, or null.
 */
import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { logBackendError } from "@/lib/logger";
import { resolveActorHouseholdId } from "@/lib/conflictOfInterest";
import { complianceReport, type ComplianceReport } from "@/lib/membership/compliance/report";
import { GET } from "@/app/api/membership-audit/compliance/route";

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/logger", () => ({ logger: { error: jest.fn() }, logBackendError: jest.fn() }));
jest.mock("@/lib/appSettings", () => ({
    ...jest.requireActual("@/lib/appSettings"),
    orgToday: jest.fn(async () => new Date("2026-11-30T00:00:00.000Z")),
    resolveDisplayTimezone: jest.fn(async () => "America/Chicago"),
}));
jest.mock("@/lib/membership/compliance/report", () => ({ ...jest.requireActual("@/lib/membership/compliance/report"), complianceReport: jest.fn() }));
jest.mock("@/lib/conflictOfInterest", () => ({ ...jest.requireActual("@/lib/conflictOfInterest"), resolveActorHouseholdId: jest.fn() }));

const TODAY = new Date("2026-11-30T00:00:00.000Z");
const STAMP_DAY = "2025-02-01T00:00:00.000Z";
const personRow = (personId: number, name: string, reason: string) => ({ personId, name, householdId: 7, programId: null, programName: null, reason });

/** One row in every list the route answers with. */
const REPORT: ComplianceReport = {
    households: [{
        id: 7,
        name: "Rivera",
        reasons: ["STALE_BG"],
        lastBackgroundCheck: STAMP_DAY,
        leads: [{ id: 20, name: "Lee Rivera", phone: "555-0199", email: "lee@x.test" }],
    }],
    peopleNeedingBgCheck: [{
        ...personRow(21, "Sam Rivera", "PERSON_BG_NEEDED"),
        programId: 3,
        programName: "Robotics",
        programs: [{ programId: 3, programName: "Robotics", role: "CORE_VOLUNTEER" }],
    }],
    peopleMissingDob: [{ ...personRow(22, "Jo Rivera", "DOB_MISSING"), programId: 3, programName: "Robotics", programs: [] }],
    peopleWithDisputedCheck: [personRow(23, "Pat Rivera", "BG_DISPUTED")],
    positionHolders: [{
        personId: 20,
        name: "Lee Rivera",
        householdId: 7,
        positions: [{ kind: "BUCKET_OWNER", label: "Bucket owner: Robotics", year: 2026 }],
        year: 2026,
        lastBackgroundCheck: null,
        standing: "NO_CHECK",
    }],
    upcomingLapses: {
        policySet: true,
        boundary: "2027-09-01T00:00:00.000Z",
        people: [{ personId: 21, name: "Sam Rivera", householdId: 7, lastBackgroundCheck: "2024-08-15T00:00:00.000Z", lapsesOn: "2026-08-15T00:00:00.000Z" }],
    },
    blanketStamped: [{
        processId: 40,
        householdId: 7,
        householdName: "Rivera",
        bgClearedAt: "2025-02-01T15:00:00.000Z",
        consentRecorded: true,
        leads: [
            { personId: 20, name: "Lee Rivera", email: "lee@x.test", likelySubject: true },
            { personId: 26, name: "Max Rivera", email: "max@x.test", likelySubject: false },
        ],
    }],
    mergeInheritedBgChecks: [{ personId: 20, name: "Lee Rivera", householdId: 7, lastBackgroundCheck: STAMP_DAY, fromName: "L. Rivera" }],
    peopleAwaitingAgreement: [{ ...personRow(24, "Ana Rivera", "AGREEMENT_OUTSTANDING"), agreementYear: 2026 }],
    peopleFreeTimeWithoutAgreement: [{ ...personRow(25, "Kim Rivera", "FREE_TIME_WITHOUT_AGREEMENT"), lastVisitAt: "2026-11-20T18:00:00.000Z" }],
};

const mockSession = jest.mocked(getServerSession);
const mockReport = jest.mocked(complianceReport);

const get = (query = "") => GET(new Request(`http://localhost/api/membership-audit/compliance${query}`) as unknown as NextRequest);
/** The one report call: on the prisma client, with these inputs. */
function expectReportFor(input: { today: Date; bgClearedSince: Date | null }) {
    expect(mockReport).toHaveBeenCalledTimes(1);
    const [db, args] = mockReport.mock.calls[0];
    expect(db).toBe(prisma);
    expect(args).toEqual(input);
}
const signIn = (claims: Record<string, unknown> | null) =>
    mockSession.mockResolvedValue(claims && { user: { id: 5, isSysadmin: false, isBoardMember: false, ...claims }, expires: "2099-01-01" });

beforeEach(() => {
    jest.clearAllMocks();
    mockReport.mockResolvedValue(REPORT);
    jest.mocked(resolveActorHouseholdId).mockResolvedValue(99);
});

describe.each([
    ["a sysadmin", { isSysadmin: true }],
    ["BOARD", { isBoardMember: true }],
])("GET /api/membership-audit/compliance for %s", (_who, claims) => {
    it("returns the report with every field the compliance page reads", async () => {
        signIn(claims);
        const res = await get();
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual(REPORT);
        expectReportFor({ today: TODAY, bgClearedSince: null });
    });
});

describe("GET /api/membership-audit/compliance about the viewer's own household", () => {
    const row = (id: number, reasons: ComplianceReport["households"][number]["reasons"]) => ({ ...REPORT.households[0], id, reasons });

    it("says nothing of its disputed checks, and keeps its other reasons and every other household", async () => {
        signIn({ isBoardMember: true });
        jest.mocked(resolveActorHouseholdId).mockResolvedValue(7);
        mockReport.mockResolvedValue({
            ...REPORT,
            households: [row(7, ["STALE_BG", "BG_DISPUTED"]), row(8, ["BG_DISPUTED"])],
            peopleWithDisputedCheck: [personRow(23, "Pat Rivera", "BG_DISPUTED"), { ...personRow(30, "Kit Sol", "BG_DISPUTED"), householdId: 8 }],
        });
        const body = await (await get()).json();
        expect(body.households.map((h: { id: number; reasons: string[] }) => [h.id, h.reasons])).toEqual([[7, ["STALE_BG"]], [8, ["BG_DISPUTED"]]]);
        expect(body.peopleWithDisputedCheck.map((p: { personId: number }) => p.personId)).toEqual([30]);
    });

    it("leaves the household off when a dispute was its only reason", async () => {
        signIn({ isBoardMember: true });
        jest.mocked(resolveActorHouseholdId).mockResolvedValue(7);
        mockReport.mockResolvedValue({ ...REPORT, households: [row(7, ["BG_DISPUTED"])] });
        expect((await (await get()).json()).households).toEqual([]);
    });
});

describe("GET /api/membership-audit/compliance bgClearedSince", () => {
    it.each([
        ["a winter day", "?bgClearedSince=2026-12-22", new Date("2026-12-22T06:00:00.000Z")],
        ["a summer day", "?bgClearedSince=2026-07-01", new Date("2026-07-01T05:00:00.000Z")],
        ["a day the calendar lacks", "?bgClearedSince=2026-02-31", null],
        ["a garbage value", "?bgClearedSince=not-a-day", null],
        ["an empty value", "?bgClearedSince=", null],
        ["no value", "", null],
    ])("reaches the report from %s", async (_case, query, expected) => {
        signIn({ isBoardMember: true });
        expect((await get(query)).status).toBe(200);
        expectReportFor({ today: TODAY, bgClearedSince: expected });
    });
});

describe("GET /api/membership-audit/compliance refusals", () => {
    it("401s a signed-out caller without running the report", async () => {
        signIn(null);
        expect((await get()).status).toBe(401);
        expect(mockReport).not.toHaveBeenCalled();
    });

    it.each([
        ["a keyholder", { isKeyholder: true }],
        ["a background-check reviewer", { isBackgroundCheckReviewer: true }],
        ["a household lead", { householdId: 7, householdLead: true }],
    ])("403s %s without running the report", async (_who, claims) => {
        signIn(claims);
        expect((await get()).status).toBe(403);
        expect(mockReport).not.toHaveBeenCalled();
    });
});

describe("GET /api/membership-audit/compliance failure", () => {
    it("logs the error and answers 500", async () => {
        signIn({ isBoardMember: true });
        mockReport.mockRejectedValueOnce(new Error("db down"));
        const res = await get();
        expect(res.status).toBe(500);
        expect(await res.json()).toEqual({ error: "Internal Server Error" });
        expect(logBackendError).toHaveBeenCalledWith(expect.any(Error), "GET /api/membership-audit/compliance");
    });
});
