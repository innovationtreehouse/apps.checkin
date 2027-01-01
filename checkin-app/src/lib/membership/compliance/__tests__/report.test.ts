/**
 * @jest-environment node
 */
import type { DbClient } from "@/lib/db-client";
import { positionHolders } from "@/lib/membership/positionHolders";
import { upcomingCheckLapses } from "@/lib/membership/upcomingCheckLapses";
import { peopleOwingCheck } from "../people";
import { loadCompliancePolicy } from "../policy";
import { complianceReport } from "../report";

jest.mock("@/lib/membership/positionHolders", () => ({ positionHolders: jest.fn(async () => []) }));
jest.mock("@/lib/membership/upcomingCheckLapses", () => ({ upcomingCheckLapses: jest.fn(async () => ({ policySet: false })) }));

const TODAY = new Date("2026-11-30T00:00:00.000Z");
const BOUNDARY = new Date("2000-09-01T00:00:00.000Z");

type FakeDb = Record<string, Record<string, jest.Mock>>;

/** A client whose every list query answers empty and whose settings answer `settings`. */
function fakeDb(settings: { orgMembershipYearBoundary: Date | null; bgRecheckMonths: number } | null): FakeDb {
    const empty = () => jest.fn(async () => []);
    return {
        boardSettings: { findUnique: jest.fn(async () => settings) },
        orgMembership: { findMany: empty() },
        orgMembershipProcess: { findMany: empty() },
        person: { findMany: empty() },
        auditLog: { findMany: empty() },
        visit: { findMany: empty() },
        household: { findMany: empty() },
    };
}
const asClient = (db: FakeDb) => db as unknown as DbClient;

beforeEach(() => jest.clearAllMocks());

describe("loadCompliancePolicy", () => {
    it.each([
        ["no settings row", null],
        ["no recheck window", { orgMembershipYearBoundary: BOUNDARY, bgRecheckMonths: 0 }],
        ["no membership-year boundary", { orgMembershipYearBoundary: null, bgRecheckMonths: 24 }],
    ])("is unset with %s", async (_case, settings) => {
        expect((await loadCompliancePolicy(asClient(fakeDb(settings)), TODAY)).checkPolicySet).toBe(false);
    });

    it("is set with both halves, with the live year on today", async () => {
        const policy = await loadCompliancePolicy(asClient(fakeDb({ orgMembershipYearBoundary: BOUNDARY, bgRecheckMonths: 24 })), TODAY);
        expect(policy).toEqual({ today: TODAY, checkPolicySet: true, boundary: BOUNDARY, bgRecheckMonths: 24, liveYear: 2026 });
    });
});

describe("peopleOwingCheck", () => {
    it("lists an administrator whose check has lapsed, with every program they staff", async () => {
        const db = fakeDb({ orgMembershipYearBoundary: BOUNDARY, bgRecheckMonths: 24 });
        db.person.findMany.mockResolvedValue([{
            id: 27,
            name: "Ray Rivera",
            householdId: 7,
            dateOfBirth: null,
            isDeclaredAdult: true,
            lastBackgroundCheck: new Date("2023-01-10T00:00:00.000Z"),
            programParticipants: [],
            programVolunteers: [{ isCore: true, program: { id: 4, name: "Robotics Spring", appliesToYear: 2026 } }],
            programsLed: [],
            instancesLed: [],
            programsAdministered: [{ program: { id: 9, name: "Summer Camp", appliesToYear: 2027 } }],
            _count: { budgetOwnersOwned: 0, budgetOwnerTreasurerships: 0, toolStatuses: 0, roles: 0 },
        }]);
        const policy = await loadCompliancePolicy(asClient(db), TODAY);

        const { needingCheck } = await peopleOwingCheck(asClient(db), policy);

        const [{ where }] = db.person.findMany.mock.calls[0];
        expect(where.OR[0].OR).toContainEqual({ programsAdministered: { some: { program: expect.any(Object) } } });
        expect(needingCheck).toEqual([{
            personId: 27, name: "Ray Rivera", householdId: 7, programId: 4, programName: "Robotics Spring", reason: "PERSON_BG_NEEDED",
            programs: [
                { programId: 9, programName: "Summer Camp", role: "ADMINISTRATOR" },
                { programId: 4, programName: "Robotics Spring", role: "CORE_VOLUNTEER" },
            ],
        }]);
    });
});

describe("peopleOwingCheck — an age to come", () => {
    it.each([
        ["an adult, who owes the check too", "ADULT", 1],
        ["a child, who owes no check", "CHILD", 0],
        ["a plain missing age", null, 0],
    ])("still lists %s as owing an age", async (_label, ageToCome, checks) => {
        const db = fakeDb({ orgMembershipYearBoundary: BOUNDARY, bgRecheckMonths: 24 });
        db.person.findMany.mockResolvedValue([{
            id: 27, name: "Ray Rivera", householdId: 7, dateOfBirth: null, isDeclaredAdult: false, ageToCome, lastBackgroundCheck: null,
            programParticipants: [], programVolunteers: [], programsLed: [], instancesLed: [], programsAdministered: [],
            _count: { budgetOwnersOwned: 1, budgetOwnerTreasurerships: 0, toolStatuses: 0, roles: 0 },
        }]);
        const { needingCheck, missingDob } = await peopleOwingCheck(asClient(db), await loadCompliancePolicy(asClient(db), TODAY));
        expect(missingDob.map((p) => [p.personId, p.reason])).toEqual([[27, "DOB_MISSING"]]);
        expect(needingCheck).toHaveLength(checks);
    });
});

describe("complianceReport", () => {
    const report = (db: FakeDb, viewerReviewsChecks = true) => complianceReport(asClient(db), { today: TODAY, bgClearedSince: null, viewerReviewsChecks });
    const obligatedQuery = (db: FakeDb) => db.person.findMany.mock.calls.find(([args]) => args.select.programParticipants);

    it("runs none of the policy-gated queries when the policy is unset", async () => {
        const db = fakeDb({ orgMembershipYearBoundary: BOUNDARY, bgRecheckMonths: 0 });
        await report(db);
        expect(db.orgMembership.findMany).not.toHaveBeenCalledWith(expect.objectContaining({ where: { status: "ACTIVE" } }));
        expect(obligatedQuery(db)).toBeUndefined();
        expect(positionHolders).not.toHaveBeenCalled();
    });

    it("runs the gated queries when the policy is set", async () => {
        const db = fakeDb({ orgMembershipYearBoundary: BOUNDARY, bgRecheckMonths: 24 });
        await report(db);
        expect(db.orgMembership.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { status: "ACTIVE" } }));
        expect(obligatedQuery(db)).toBeDefined();
        expect(positionHolders).toHaveBeenCalledWith(db, BOUNDARY, 24, TODAY, true);
    });

    it("tells the position holders when the viewer does not review checks", async () => {
        const db = fakeDb({ orgMembershipYearBoundary: BOUNDARY, bgRecheckMonths: 24 });
        await report(db, false);
        expect(positionHolders).toHaveBeenCalledWith(db, BOUNDARY, 24, TODAY, false);
    });

    it("skips the household query when no household has a reason", async () => {
        const db = fakeDb({ orgMembershipYearBoundary: BOUNDARY, bgRecheckMonths: 24 });
        expect((await report(db)).households).toEqual([]);
        expect(db.household.findMany).not.toHaveBeenCalled();
    });

    it("shapes the households that have a reason, with every reason", async () => {
        const db = fakeDb({ orgMembershipYearBoundary: BOUNDARY, bgRecheckMonths: 24 });
        db.orgMembership.findMany.mockImplementation(async ({ where }) => (where.status === "ACTIVE" ? [{ householdId: 7, processes: [] }] : []));
        db.orgMembershipProcess.findMany.mockImplementation(async ({ where }) =>
            where.status === "PENDING_BG_CLEARANCE" ? [{ orgMembership: { householdId: 7 } }, { orgMembership: null }] : []);
        db.household.findMany.mockResolvedValue([{ id: 7, name: "", householdMembers: [] }]);
        expect((await report(db)).households).toEqual([
            { id: 7, name: "Household #7", reasons: ["STALE_BG", "STUCK_BG_CLEARANCE"], lastBackgroundCheck: null, leads: [] },
        ]);
        expect(db.household.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: [7] } } }));
    });

    it("hands upcomingCheckLapses its client and the settings it read, and null with no settings row", async () => {
        const withSettings = fakeDb({ orgMembershipYearBoundary: BOUNDARY, bgRecheckMonths: 24 });
        await report(withSettings);
        expect(upcomingCheckLapses).toHaveBeenLastCalledWith(withSettings, { orgMembershipYearBoundary: BOUNDARY, bgRecheckMonths: 24 }, TODAY);
        const withoutSettings = fakeDb(null);
        await report(withoutSettings);
        expect(upcomingCheckLapses).toHaveBeenLastCalledWith(withoutSettings, null, TODAY);
    });
});
