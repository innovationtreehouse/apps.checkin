/**
 * @jest-environment node
 *
 * A run's leader, the Board and sysadmins see whether each of the run's
 * volunteers and administrators has a lapsed background check; nobody else does.
 */
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { peopleLackingCurrentCheck } from "@/lib/membership/positionCheck";
import { SENT_BACK_AUDIT, UNDECIDED_REJECTIONS } from "@/test-helpers/undecidedRejection";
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
        boardSettings: { findUnique: jest.fn() },
        orgMembershipProcess: { findMany: jest.fn() },
        auditLog: { findMany: jest.fn() },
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
const db = prisma as unknown as { program: { findUnique: jest.Mock; findMany: jest.Mock }; programAdministrator: { findMany: jest.Mock } };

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

async function staffChecks(): Promise<{ personId: number; bgCheckLapsed: boolean }[]> {
    const res = await GET(new Request(`http://localhost/api/programs/${PROGRAM_ID}`) as never, { params: Promise.resolve({ id: String(PROGRAM_ID) }) });
    expect(res.status).toBe(200);
    return (await res.json()).staffChecks;
}

const byPerson = (checks: { personId: number; bgCheckLapsed: boolean }[]) =>
    Object.fromEntries(checks.map(c => [c.personId, c.bgCheckLapsed]));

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

describe.each(UNDECIDED_REJECTIONS)("a volunteer whose check date is valid while a rejection is undecided (%s)", (rejection) => {
    const DISPUTED_VOLUNTEER = 501;
    const CORE_VOLUNTEER = 502;
    const OLD_CHECK_VOLUNTEER = 503;
    const ADMINISTRATOR = 601;
    const now = new Date();
    const adult = (id: number, lastBackgroundCheck: Date) => ({ id, dateOfBirth: new Date("1980-01-01T00:00:00Z"), isDeclaredAdult: true, ageToCome: null, lastBackgroundCheck });
    const people = [adult(DISPUTED_VOLUNTEER, now), adult(CORE_VOLUNTEER, now), adult(OLD_CHECK_VOLUNTEER, new Date("2001-01-01T00:00:00Z")), adult(ADMINISTRATOR, now)];
    const mocked = prisma as unknown as Record<"person" | "programVolunteer" | "orgMembershipProcess" | "auditLog", { findMany: jest.Mock }> & { boardSettings: { findUnique: jest.Mock } };

    beforeEach(() => {
        jest.mocked(peopleLackingCurrentCheck).mockImplementation(jest.requireActual<typeof import("@/lib/membership/positionCheck")>("@/lib/membership/positionCheck").peopleLackingCurrentCheck);
        db.program.findUnique.mockResolvedValue({ ...program, volunteers: [volunteer(DISPUTED_VOLUNTEER, false), volunteer(CORE_VOLUNTEER, true), volunteer(OLD_CHECK_VOLUNTEER, false)] });
        db.programAdministrator.findMany.mockImplementation(async ({ where }: { where: { personId?: number } }) =>
            where.personId === undefined || where.personId === ADMINISTRATOR ? [{ programId: PROGRAM_ID, personId: ADMINISTRATOR, program: { participants: [] } }] : []);
        mocked.programVolunteer.findMany.mockImplementation(async ({ where }: { where: { personId?: number } }) =>
            where.personId === CORE_VOLUNTEER ? [{ programId: PROGRAM_ID, personId: CORE_VOLUNTEER, isCore: true, program: { participants: [] } }] : []);
        mocked.person.findMany.mockImplementation(async ({ where }: { where: { id?: { in?: number[] } } }) => people.filter(p => where.id?.in?.includes(p.id)));
        mocked.boardSettings.findUnique.mockResolvedValue({ orgMembershipYearBoundary: new Date("2000-09-01T00:00:00Z"), bgRecheckMonths: 27 });
        mocked.orgMembershipProcess.findMany.mockResolvedValue([{ id: 9, subjectPersonId: DISPUTED_VOLUNTEER, status: rejection === "blocked" ? "BLOCKED" : "PENDING_BG_REVIEW", bgConsentAt: now }]);
        mocked.auditLog.findMany.mockResolvedValue(rejection === "blocked" ? [] : [{ affectedEntityId: 9, ...SENT_BACK_AUDIT }]);
    });

    it.each([
        ["the run's leader", { ...ROLES, id: LEAD_ID }],
        ["the Board", { ...ROLES, id: 77, isBoardMember: true }],
        ["a sysadmin", { ...ROLES, id: 78, isSysadmin: true }],
    ])("shows %s no lapsed check for them, and still shows an old one", async (_who, user) => {
        session.mockResolvedValue({ user: { ...user, householdId: 9 } });
        expect(byPerson(await staffChecks())).toEqual({ [DISPUTED_VOLUNTEER]: false, [CORE_VOLUNTEER]: false, [OLD_CHECK_VOLUNTEER]: true, [ADMINISTRATOR]: false });
    });

    it.each([
        ["a core volunteer", { ...ROLES, id: CORE_VOLUNTEER }],
        ["an administrator", { ...ROLES, id: ADMINISTRATOR }],
        ["Finance", { ...ROLES, id: 79, isFinance: true }],
    ])("tells %s about nobody's check", async (_who, user) => {
        session.mockResolvedValue({ user: { ...user, householdId: 9 } });
        expect(await staffChecks()).toEqual([]);
        // The roster view computes the entries, and the stripper then drops them.
        expect(peopleLackingCurrentCheck).toHaveBeenCalled();
    });
});
