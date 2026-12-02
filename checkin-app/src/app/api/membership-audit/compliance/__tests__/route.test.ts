/**
 * @jest-environment node
 *
 * The compliance GET through handler(): sysadmin and board receive every field the
 * compliance page reads, a caller outside the gate is refused before any query runs,
 * and a failed query is logged.
 */
import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { logBackendError } from "@/lib/logger";
import { personBgVerdict } from "@/lib/membership/personBgCheck";
import { positionHolders, type PositionHolderRow } from "@/lib/membership/positionHolders";
import { upcomingCheckLapses, type UpcomingLapses } from "@/lib/membership/upcomingCheckLapses";
import { GET } from "@/app/api/membership-audit/compliance/route";

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/logger", () => ({ logger: { error: jest.fn() }, logBackendError: jest.fn() }));
jest.mock("@/lib/appSettings", () => ({
    ...jest.requireActual("@/lib/appSettings"),
    orgToday: jest.fn(async () => new Date("2026-11-30T00:00:00.000Z")),
}));
jest.mock("@/lib/membership/checkStanding", () => ({
    ...jest.requireActual("@/lib/membership/checkStanding"),
    householdCheckStandings: jest.fn(async () => ({ members: [], awaitingNaming: false })),
    householdQualifies: jest.fn(() => false),
    loadCheckReviews: jest.fn(async () => new Map()),
    disputingReviews: jest.fn(() => [{}]),
}));
jest.mock("@/lib/membership/personBgCheck", () => ({
    ...jest.requireActual("@/lib/membership/personBgCheck"),
    personBgVerdict: jest.fn(),
}));
jest.mock("@/lib/membership/positionHolders", () => ({
    ...jest.requireActual("@/lib/membership/positionHolders"),
    positionHolders: jest.fn(),
}));
jest.mock("@/lib/membership/upcomingCheckLapses", () => ({
    ...jest.requireActual("@/lib/membership/upcomingCheckLapses"),
    upcomingCheckLapses: jest.fn(),
}));
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        boardSettings: { findUnique: jest.fn() },
        orgMembership: { findMany: jest.fn() },
        orgMembershipProcess: { findMany: jest.fn() },
        person: { findMany: jest.fn() },
        auditLog: { findMany: jest.fn() },
        visit: { findMany: jest.fn() },
        household: { findMany: jest.fn() },
    },
}));

const db = prisma as unknown as Record<string, Record<string, jest.Mock>>;
const mockSession = jest.mocked(getServerSession);

const LAPSES: UpcomingLapses = {
    policySet: true,
    boundary: "2027-09-01T00:00:00.000Z",
    people: [{ personId: 21, name: "Sam Rivera", householdId: 7, lastBackgroundCheck: "2024-08-15T00:00:00.000Z", lapsesOn: "2026-08-15T00:00:00.000Z" }],
};
const HOLDER: PositionHolderRow = {
    personId: 20,
    name: "Lee Rivera",
    householdId: 7,
    positions: [{ kind: "BUCKET_OWNER", label: "Bucket owner: Robotics", year: 2026 }],
    year: 2026,
    lastBackgroundCheck: null,
    standing: "NO_CHECK",
};
const STAMP_DAY = new Date("2025-02-01T00:00:00.000Z");
const lead = (id: number, name: string) => ({ id, name, phone: "555-0199", email: `${name.split(" ")[0].toLowerCase()}@x.test`, lastBackgroundCheck: STAMP_DAY });
const obligated = (id: number, name: string) => ({
    id,
    name,
    householdId: 7,
    dateOfBirth: null,
    isDeclaredAdult: true,
    lastBackgroundCheck: null,
    programParticipants: [{ program: { id: 3, name: "Robotics", appliesToYear: 2026 } }],
    programVolunteers: [],
    programsLed: [],
    instancesLed: [],
    programsAdministered: [],
    _count: { budgetOwnersOwned: 0, budgetOwnerTreasurerships: 0, roles: 0 },
});

/** One row in every list the route answers with. */
function seed() {
    db.boardSettings.findUnique.mockResolvedValue({ id: 1, bgRecheckMonths: 24, orgMembershipYearBoundary: new Date("2026-09-01T00:00:00.000Z") });
    db.orgMembership.findMany.mockImplementation(async ({ where }: { where: { status: unknown } }) =>
        where.status === "ACTIVE" ? [{ householdId: 7, processes: [{ appliesToYear: 2026 }] }] : []);
    db.orgMembershipProcess.findMany.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
        if (where.kind === "PERSON_BG") return [{ subjectPersonId: 23 }];
        if (where.kind === "PERSON_AGREEMENT") return [{ subjectPerson: { id: 24, name: "Ana Rivera", householdId: 7 } }];
        if (where.bgClearedAt) {
            return [{
                id: 40,
                bgClearedAt: new Date("2025-02-01T15:00:00.000Z"),
                attestations: [],
                orgMembership: { household: { id: 7, name: "Rivera", householdMembers: [lead(20, "Lee Rivera"), lead(26, "Max Rivera")] } },
            }];
        }
        return [];
    });
    db.person.findMany.mockImplementation(async (args: { where: Record<string, unknown>; select: Record<string, unknown> }) => {
        if (args.select.programParticipants) return [obligated(21, "Sam Rivera"), obligated(22, "Jo Rivera")];
        if (args.where.mergedArchive) {
            return [{
                id: 20,
                name: "Lee Rivera",
                email: "lee@x.test",
                householdId: 7,
                lastBackgroundCheck: STAMP_DAY,
                mergedArchive: [{ fromId: 30, snapshot: { name: "L. Rivera", lastBackgroundCheck: STAMP_DAY.toISOString() } }],
            }];
        }
        return [{ id: 23, name: "Pat Rivera", householdId: 7 }];
    });
    db.auditLog.findMany.mockResolvedValue([{ affectedEntityId: 40, actorId: 20, newData: { bgConsentAt: true } }]);
    db.visit.findMany.mockResolvedValue([{
        arrivedAt: new Date("2026-11-20T18:00:00.000Z"),
        person: { id: 25, name: "Kim Rivera", householdId: 7, dateOfBirth: null, isDeclaredAdult: true },
    }]);
    db.household.findMany.mockResolvedValue([{ id: 7, name: "Rivera", householdMembers: [lead(20, "Lee Rivera")] }]);
    jest.mocked(personBgVerdict).mockImplementation((p) => ((p as { id?: number }).id === 22 ? "DOB_MISSING" : "NEEDED"));
    jest.mocked(positionHolders).mockResolvedValue([HOLDER]);
    jest.mocked(upcomingCheckLapses).mockResolvedValue(LAPSES);
}

const get = () => GET(new Request("http://localhost/api/membership-audit/compliance") as unknown as NextRequest);
const signIn = (claims: Record<string, unknown> | null) =>
    mockSession.mockResolvedValue(claims && { user: { id: 5, isSysadmin: false, isBoardMember: false, ...claims }, expires: "2099-01-01" });
const keys = (o: object) => Object.keys(o).sort();

const PERSON_KEYS = ["householdId", "name", "personId", "programId", "programName", "reason"];
const OBLIGATED_KEYS = [...PERSON_KEYS, "programs"].sort();

beforeEach(() => {
    jest.clearAllMocks();
    seed();
});

describe.each([
    ["a sysadmin", { isSysadmin: true }],
    ["BOARD", { isBoardMember: true }],
])("GET /api/membership-audit/compliance for %s", (_who, claims) => {
    it("keeps every field the compliance page reads", async () => {
        signIn(claims);
        const res = await get();
        expect(res.status).toBe(200);
        const body = await res.json();

        expect(keys(body)).toEqual([
            "blanketStamped", "households", "mergeInheritedBgChecks", "peopleAwaitingAgreement", "peopleFreeTimeWithoutAgreement",
            "peopleMissingDob", "peopleNeedingBgCheck", "peopleWithDisputedCheck", "positionHolders", "upcomingLapses",
        ]);
        expect(body.upcomingLapses).toEqual(LAPSES);
        expect(body.positionHolders).toEqual([HOLDER]);

        expect(body.households).toEqual([{
            id: 7,
            name: "Rivera",
            reasons: ["STALE_BG"],
            lastBackgroundCheck: STAMP_DAY.toISOString(),
            leads: [{ id: 20, name: "Lee Rivera", phone: "555-0199", email: "lee@x.test" }],
        }]);
        for (const list of ["peopleNeedingBgCheck", "peopleMissingDob"]) {
            expect([list, body[list].map(keys)]).toEqual([list, [OBLIGATED_KEYS]]);
        }
        for (const list of ["peopleWithDisputedCheck", "peopleAwaitingAgreement"]) {
            expect([list, body[list].map(keys)]).toEqual([list, [PERSON_KEYS]]);
        }
        expect(body.peopleNeedingBgCheck[0]).toMatchObject({ personId: 21, programName: "Robotics", reason: "PERSON_BG_NEEDED" });
        expect(body.peopleMissingDob[0]).toMatchObject({ personId: 22, reason: "DOB_MISSING" });
        expect(body.peopleWithDisputedCheck[0]).toMatchObject({ personId: 23, reason: "BG_DISPUTED" });
        expect(body.peopleAwaitingAgreement[0]).toMatchObject({ personId: 24, reason: "AGREEMENT_OUTSTANDING" });
        expect(body.peopleFreeTimeWithoutAgreement).toEqual([{
            personId: 25,
            name: "Kim Rivera",
            householdId: 7,
            programId: null,
            programName: null,
            reason: "FREE_TIME_WITHOUT_AGREEMENT",
            lastVisitAt: "2026-11-20T18:00:00.000Z",
        }]);
        expect(body.blanketStamped).toEqual([{
            processId: 40,
            householdId: 7,
            householdName: "Rivera",
            bgClearedAt: "2025-02-01T15:00:00.000Z",
            consentRecorded: true,
            leads: [
                { personId: 20, name: "Lee Rivera", email: "lee@x.test", likelySubject: true },
                { personId: 26, name: "Max Rivera", email: "max@x.test", likelySubject: false },
            ],
        }]);
        expect(body.mergeInheritedBgChecks).toEqual([{
            personId: 20,
            name: "Lee Rivera",
            householdId: 7,
            lastBackgroundCheck: STAMP_DAY.toISOString(),
            fromName: "L. Rivera",
        }]);
    });
});

describe("GET /api/membership-audit/compliance program administrators", () => {
    it("lists an administrator whose check has lapsed, judged at their program's year", async () => {
        signIn({ isBoardMember: true });
        const admin = {
            ...obligated(27, "Ray Rivera"),
            lastBackgroundCheck: new Date("2023-01-10T00:00:00.000Z"),
            programParticipants: [],
            programsAdministered: [{ program: { id: 9, name: "Summer Camp", appliesToYear: 2027 } }],
        };
        db.person.findMany.mockImplementation(async (args: { select: Record<string, unknown> }) =>
            args.select.programParticipants ? [admin] : []);

        const body = await (await get()).json();

        const obligatedQuery = db.person.findMany.mock.calls.find(([args]) => args.select.programParticipants)![0];
        expect(obligatedQuery.where.OR[0].OR).toContainEqual({ programsAdministered: { some: { program: expect.any(Object) } } });
        expect(jest.mocked(personBgVerdict)).toHaveBeenCalledWith(admin, new Date("2027-09-01T00:00:00.000Z"), expect.any(Date));
        expect(body.peopleNeedingBgCheck).toEqual([{
            personId: 27, name: "Ray Rivera", householdId: 7, programId: 9, programName: "Summer Camp", reason: "PERSON_BG_NEEDED",
            programs: [{ programId: 9, programName: "Summer Camp", role: "ADMINISTRATOR" }],
        }]);
    });

    it("lists every program a person staffs with their role on it, and no program they only attend", async () => {
        signIn({ isBoardMember: true });
        const staff = {
            ...obligated(28, "Dee Rivera"),
            programVolunteers: [{ isCore: true, program: { id: 4, name: "Robotics Spring", appliesToYear: 2026 } }],
            programsAdministered: [{ program: { id: 9, name: "Summer Camp", appliesToYear: 2027 } }],
        };
        db.person.findMany.mockImplementation(async (args: { select: Record<string, unknown> }) =>
            args.select.programParticipants ? [staff] : []);

        const body = await (await get()).json();

        expect(body.peopleNeedingBgCheck[0].programs).toEqual([
            { programId: 9, programName: "Summer Camp", role: "ADMINISTRATOR" },
            { programId: 4, programName: "Robotics Spring", role: "CORE_VOLUNTEER" },
        ]);
    });
});

describe("GET /api/membership-audit/compliance refusals", () => {
    it("401s a signed-out caller without running a query", async () => {
        signIn(null);
        expect((await get()).status).toBe(401);
        expect(db.boardSettings.findUnique).not.toHaveBeenCalled();
    });

    it.each([
        ["a keyholder", { isKeyholder: true }],
        ["a background-check reviewer", { isBackgroundCheckReviewer: true }],
        ["a household lead", { householdId: 7, householdLead: true }],
    ])("403s %s without running a query", async (_who, claims) => {
        signIn(claims);
        expect((await get()).status).toBe(403);
        expect(db.boardSettings.findUnique).not.toHaveBeenCalled();
    });
});

describe("GET /api/membership-audit/compliance failure", () => {
    it("logs the error and answers 500", async () => {
        signIn({ isBoardMember: true });
        db.boardSettings.findUnique.mockRejectedValueOnce(new Error("db down"));
        const res = await get();
        expect(res.status).toBe(500);
        expect(await res.json()).toEqual({ error: "Internal Server Error" });
        expect(logBackendError).toHaveBeenCalledWith(expect.any(Error), "GET /api/membership-audit/compliance");
    });
});
