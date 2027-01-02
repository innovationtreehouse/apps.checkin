/**
 * @jest-environment node
 *
 * A run's leader, the Board and sysadmins see whether each of the run's
 * volunteers and administrators has a lapsed background check, and which of them
 * are in the viewer's own household; nobody else does.
 */
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { peopleLackingCurrentCheck } from "@/lib/membership/positionCheck";
import { GET } from "@/app/api/programs/[id]/route";

jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        program: { findUnique: jest.fn(), findMany: jest.fn() },
        programVolunteer: { findMany: jest.fn().mockResolvedValue([]) },
        programAdministrator: { findMany: jest.fn() },
        programParticipant: { findMany: jest.fn().mockResolvedValue([]) },
        person: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn(), findUnique: jest.fn() },
        event: { findMany: jest.fn().mockResolvedValue([]) },
    },
}));
jest.mock("@/lib/orgMembership", () => ({
    isActiveOrgMember: jest.fn(async () => false),
    isMembershipFeeSettled: jest.fn(async () => false),
    isMembershipFeeSettledThrough: jest.fn(async () => false),
    programCoverageDate: jest.fn(async () => new Date("2026-12-31T00:00:00Z")),
}));
jest.mock("@/lib/membership/positionCheck", () => ({ peopleLackingCurrentCheck: jest.fn() }));

const PROGRAM_ID = 100;
const LEAD_ID = 10;
const LAPSED_VOLUNTEER = 301;
const CURRENT_VOLUNTEER = 302;
const LAPSED_ADMINISTRATOR = 401;
const LAPSED = new Set([LAPSED_VOLUNTEER, LAPSED_ADMINISTRATOR]);

const volunteer = (personId: number, isCore: boolean) => ({
    programId: PROGRAM_ID, personId, isCore, person: { id: personId, name: `Volunteer ${personId}`, email: `v${personId}@example.com` },
});

const program = {
    id: PROGRAM_ID, name: "Robotics", leadMentorId: LEAD_ID,
    startAt: new Date("2026-09-01T00:00:00Z"), endAt: new Date("2026-12-31T00:00:00Z"),
    appliesToYear: 2026, offSaleAt: null, phase: "RUNNING", enrollmentStatus: "OPEN",
    orgMemberOnly: false, publiclyVisible: true, announceOnOpen: false, minAge: null, maxAge: null,
    maxParticipants: null, orgMemberPriceCents: null, nonOrgMemberPriceCents: null,
    shopifyProductId: null, shopifyVariantId: null, claimantShopifyVariantId: null,
    confirmationRemindersSetAt: null,
    volunteers: [volunteer(LAPSED_VOLUNTEER, true), volunteer(CURRENT_VOLUNTEER, false)],
    participants: [],
    events: [],
    leadMentor: { id: LEAD_ID, name: "Lead", email: "lead@example.com" },
    _count: { participants: 0, volunteers: 2 },
};

const ROLES = { isSysadmin: false, isBoardMember: false, isKeyholder: false, isFinance: false };
const session = getServerSession as jest.Mock;
const db = prisma as unknown as { program: { findUnique: jest.Mock; findMany: jest.Mock }; programAdministrator: { findMany: jest.Mock }; person: { findMany: jest.Mock; findUnique: jest.Mock } };

beforeEach(() => {
    jest.clearAllMocks();
    db.program.findUnique.mockResolvedValue(program);
    db.program.findMany.mockImplementation(async ({ where }: { where: { leadMentorId: number } }) =>
        where.leadMentorId === LEAD_ID ? [{ id: PROGRAM_ID, participants: [] }] : []);
    // The run's administrators; asked about the caller alone, the caller administers nothing.
    db.programAdministrator.findMany.mockImplementation(async ({ where }: { where: { personId?: number } }) =>
        where.personId === undefined ? [{ personId: LAPSED_ADMINISTRATOR }] : []);
    (peopleLackingCurrentCheck as jest.Mock).mockImplementation(async (_db: unknown, ids: number[]) => new Set(ids.filter(id => LAPSED.has(id))));
});

type Check = { personId: number; bgCheckLapsed: boolean; ownHousehold: boolean };

async function staffChecks(): Promise<Check[]> {
    const res = await GET(new Request(`http://localhost/api/programs/${PROGRAM_ID}`) as never, { params: Promise.resolve({ id: String(PROGRAM_ID) }) });
    expect(res.status).toBe(200);
    return (await res.json()).staffChecks;
}

const byPerson = (checks: Check[], flag: "bgCheckLapsed" | "ownHousehold" = "bgCheckLapsed") =>
    Object.fromEntries(checks.map(c => [c.personId, c[flag]]));

it.each([
    ["the run's leader", { ...ROLES, id: LEAD_ID }],
    ["the Board", { ...ROLES, id: 77, isBoardMember: true }],
    ["a sysadmin", { ...ROLES, id: 78, isSysadmin: true }],
])("tells %s which volunteers and administrators have a lapsed check", async (_who, user) => {
    session.mockResolvedValue({ user: { ...user, householdId: 9 } });
    expect(byPerson(await staffChecks())).toEqual({
        [LAPSED_VOLUNTEER]: true,
        [CURRENT_VOLUNTEER]: false,
        [LAPSED_ADMINISTRATOR]: true,
    });
});

describe("the viewer's own household", () => {
    beforeEach(() => {
        session.mockResolvedValue({ user: { ...ROLES, id: LEAD_ID, householdId: 9 } });
        db.person.findMany.mockResolvedValue([
            { id: LAPSED_VOLUNTEER, householdId: 9 },
            { id: CURRENT_VOLUNTEER, householdId: 20 },
            { id: LAPSED_ADMINISTRATOR, householdId: 30 },
        ]);
    });
    afterEach(() => {
        db.person.findMany.mockResolvedValue([]);
        db.person.findUnique.mockResolvedValue(undefined);
    });

    it("marks a volunteer in it and no one else, sending no household id", async () => {
        db.person.findUnique.mockResolvedValue({ householdId: 9 });
        const checks = await staffChecks();
        expect(byPerson(checks, "ownHousehold")).toEqual({
            [LAPSED_VOLUNTEER]: true,
            [CURRENT_VOLUNTEER]: false,
            [LAPSED_ADMINISTRATOR]: false,
        });
        for (const check of checks) expect(check).not.toHaveProperty("householdId");
    });

    it("marks everyone when it can't be resolved", async () => {
        db.person.findUnique.mockResolvedValue(null);
        expect(Object.values(byPerson(await staffChecks(), "ownHousehold"))).toEqual([true, true, true]);
    });
});

it("tells nobody about a finished run's staff, and checks nobody", async () => {
    db.program.findUnique.mockResolvedValue({ ...program, phase: "FINISHED" });
    session.mockResolvedValue({ user: { ...ROLES, id: LEAD_ID, householdId: 9 } });
    expect(await staffChecks()).toEqual([]);
    expect(peopleLackingCurrentCheck).not.toHaveBeenCalled();
});

it("tells Finance nothing, though it reads the whole roster", async () => {
    session.mockResolvedValue({ user: { ...ROLES, id: 79, householdId: 9, isFinance: true } });
    expect(await staffChecks()).toEqual([]);
});

it("tells an anonymous caller nothing and checks nobody", async () => {
    session.mockResolvedValue(null);
    expect(await staffChecks()).toEqual([]);
    expect(peopleLackingCurrentCheck).not.toHaveBeenCalled();
});
