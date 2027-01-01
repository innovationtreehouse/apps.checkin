/**
 * @jest-environment node
 */
/**
 * GET /api/programs serves the public catalog through handler(): an anonymous
 * caller, a session the handler refuses and a signed-in member all get the same
 * rows and Program columns, a signed-in caller also gets viewerAdministers, and
 * leadMentorNotificationSettings never leaves the server.
 */
import type { NextRequest as NextRequestType } from "next/server";
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { orgToday } from "@/lib/appSettings";
import { isMembershipFeeSettled } from "@/lib/orgMembership";
import { clearStaleCache } from "@/lib/staleCache";
import { calendarDayIn } from "@/lib/time";
import { GET } from "@/app/api/programs/route";

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: { program: { findMany: jest.fn() }, programAdministrator: { findMany: jest.fn() } },
}));
jest.mock("@/lib/orgMembership", () => ({
    ...jest.requireActual("@/lib/orgMembership"),
    isMembershipFeeSettled: jest.fn(),
}));
jest.mock("@/lib/appSettings", () => ({
    ...jest.requireActual("@/lib/appSettings"),
    orgToday: jest.fn(async () => new Date("2026-06-01T00:00:00Z")),
}));
jest.mock("@/lib/logger", () => ({
    ...jest.requireActual("@/lib/logger"),
    logBackendError: jest.fn(),
}));

const { NextRequest } = jest.requireActual<{ NextRequest: typeof NextRequestType }>("next/server");
const mockSession = getServerSession as jest.MockedFunction<typeof getServerSession>;
const findMany = prisma.program.findMany as unknown as jest.Mock;
const administeredFindMany = prisma.programAdministrator.findMany as unknown as jest.Mock;

const CATALOG_FIELDS = [
    "id", "name", "leadMentorId", "startAt", "endAt", "appliesToYear", "phase",
    "enrollmentStatus", "offSaleAt", "orgMemberOnly", "publiclyVisible", "announceOnOpen",
    "minAge", "maxAge", "maxParticipants", "orgMemberPriceCents", "nonOrgMemberPriceCents",
    "shopifyProductId", "shopifyVariantId", "claimantShopifyProductId", "claimantShopifyVariantId",
    "previousRunId", "ongoing", "reservationsEnabled", "confirmationDeadline", "confirmationReminderDays",
];

const COUNTS = { participants: 2, volunteers: 1, events: 3 };

// A row as the database would hand it back, with the personal column the stripper must drop.
function dbRow(): Record<string, unknown> {
    return {
        id: 11,
        name: "Robotics",
        leadMentorId: 5,
        startAt: new Date("2026-07-01T00:00:00Z"),
        endAt: new Date("2026-08-01T00:00:00Z"),
        appliesToYear: 2026,
        phase: "ENROLLMENT",
        enrollmentStatus: "OPEN",
        offSaleAt: null,
        orgMemberOnly: false,
        publiclyVisible: false,
        announceOnOpen: false,
        minAge: 8,
        maxAge: 14,
        maxParticipants: 2,
        orgMemberPriceCents: 5000,
        nonOrgMemberPriceCents: 7000,
        shopifyProductId: "p1",
        shopifyVariantId: "v1",
        claimantShopifyProductId: "p2",
        claimantShopifyVariantId: "v2",
        previousRunId: null,
        ongoing: false,
        reservationsEnabled: false,
        confirmationDeadline: null,
        confirmationReminderDays: null,
        leadMentorNotificationSettings: { emailOnEnroll: true },
    };
}

type Select = { select?: { name?: unknown; _count?: unknown } };

// The anonymous path reads rows and counts in two queries; a session reads both in one.
function serveRows() {
    findMany.mockImplementation(async ({ select }: Select) => {
        if (select?._count && !select.name) return [{ id: 11, _count: COUNTS }];
        return [select?._count ? { ...dbRow(), _count: COUNTS } : dbRow()];
    });
}

function signIn(user: Record<string, unknown> | null) {
    mockSession.mockResolvedValue(user ? { user: { householdId: 7, isSysadmin: false, isBoardMember: false, ...user }, expires: "2099-01-01" } : null);
}

async function catalog(user: Record<string, unknown> | null, query = "") {
    signIn(user);
    const res = await GET(new NextRequest(`http://localhost/api/programs${query}`));
    return { status: res.status, body: (await res.json()) as Record<string, unknown>[] };
}

function whereOf(call: number) {
    return (findMany.mock.calls[call][0] as { where: unknown }).where;
}

beforeEach(() => {
    jest.clearAllMocks();
    clearStaleCache();
    mockSession.mockReset();
    jest.mocked(isMembershipFeeSettled).mockResolvedValue(false);
    administeredFindMany.mockResolvedValue([]);
    serveRows();
});

describe("GET /api/programs", () => {
    it("gives an anonymous caller the catalog columns, counts and enrollmentClosedBy only", async () => {
        const { status, body } = await catalog(null);
        expect(status).toBe(200);
        expect(body).toHaveLength(1);
        expect(Object.keys(body[0]).sort()).toEqual([...CATALOG_FIELDS, "enrollmentClosedBy", "_count"].sort());
        expect(body[0]._count).toEqual(COUNTS);
        expect(body[0].enrollmentClosedBy).toBe("FULL");
        expect(body[0]).not.toHaveProperty("leadMentorNotificationSettings");
        expect(administeredFindMany).not.toHaveBeenCalled();
    });

    it("tells a signed-in caller which programs they administer, and never a signed-out visitor after them", async () => {
        findMany.mockImplementation(async ({ select }: Select) =>
            [11, 12].map((id) => (select?._count && !select.name ? { id, _count: COUNTS } : { ...dbRow(), id })));
        administeredFindMany.mockResolvedValue([{ programId: 11 }]);

        const { body } = await catalog({ id: 5 });
        expect(body.map((row) => [row.id, row.viewerAdministers])).toEqual([[11, true], [12, false]]);
        expect(administeredFindMany).toHaveBeenCalledTimes(1);
        expect(administeredFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { personId: 5 } }));

        const anonymous = await catalog(null);
        expect(anonymous.body).toHaveLength(2);
        for (const row of anonymous.body) expect(row).not.toHaveProperty("viewerAdministers");
        expect(administeredFindMany).toHaveBeenCalledTimes(1);
    });

    it.each([
        ["a denied household", { id: 5, denied: true }],
        ["an open household question", { id: 5, householdJoinPending: true }],
        ["no person behind the session", { id: 0, isBoardMember: true }],
    ])("treats a session refused for %s as anonymous", async (_label, user) => {
        const anonymous = await catalog(null);
        const anonymousWhere = whereOf(0);
        findMany.mockClear();
        clearStaleCache();

        const refused = await catalog(user);
        expect(refused).toEqual(anonymous);
        expect(whereOf(0)).toEqual(anonymousWhere);
        expect(isMembershipFeeSettled).not.toHaveBeenCalled();
    });

    it("gives a signed-in member the catalog an anonymous caller gets, plus viewerAdministers", async () => {
        const anonymous = await catalog(null);
        const member = await catalog({ id: 5 });
        expect(member).toEqual({ ...anonymous, body: anonymous.body.map((row) => ({ ...row, viewerAdministers: false })) });
        expect(member.body[0]).not.toHaveProperty("leadMentorNotificationSettings");
        expect(isMembershipFeeSettled).toHaveBeenCalledWith(5);
    });

    const NOT_PLANNING = { phase: { not: "PLANNING" } };
    const OWN_IN_PLANNING = { phase: "PLANNING", OR: [{ leadMentorId: 5 }, { administrators: { some: { personId: 5 } } }] };
    const OPEN_TO_ALL_OR_SHOWN = { OR: [{ orgMemberOnly: false }, { publiclyVisible: true }] };

    it("holds back from an operations volunteer planning programs they neither lead nor administer, and unshown members-only programs", async () => {
        await catalog({ id: 5, isOperations: true });
        expect(whereOf(0)).toEqual({ AND: [{ OR: [OWN_IN_PLANNING, { AND: [OPEN_TO_ALL_OR_SHOWN, NOT_PLANNING] }] }] });
    });

    it("shows an operations volunteer members-only programs once their household's fee is settled", async () => {
        jest.mocked(isMembershipFeeSettled).mockResolvedValue(true);
        await catalog({ id: 5, isOperations: true });
        expect(whereOf(0)).toEqual({ AND: [{ OR: [OWN_IN_PLANNING, { AND: [NOT_PLANNING] }] }] });
    });

    it("holds nothing back from an operations volunteer on the Board", async () => {
        await catalog({ id: 5, isOperations: true, isBoardMember: true });
        expect(whereOf(0)).toBeUndefined();
    });

    it("exempts only a signed-in viewer's own programs in planning from the active list's conditions", async () => {
        const notEnded = { endAt: { gte: new Date("2026-06-01T00:00:00Z") } };
        await catalog({ id: 5 }, "?active=true");
        expect(whereOf(0)).toEqual({ AND: [{ OR: [OWN_IN_PLANNING, { AND: [notEnded, OPEN_TO_ALL_OR_SHOWN, NOT_PLANNING] }] }] });
        findMany.mockClear();

        await catalog({ id: 5, isBoardMember: true }, "?active=true");
        expect(whereOf(0)).toEqual({ AND: [{ OR: [OWN_IN_PLANNING, { AND: [notEnded] }] }] });
        findMany.mockClear();

        await catalog(null, "?active=true");
        expect(whereOf(0)).toEqual({ AND: [notEnded, OPEN_TO_ALL_OR_SHOWN, NOT_PLANNING] });
    });

    it.each([
        ["a signed-out visitor", null],
        ["a signed-in member", { id: 5 }],
    ])("keeps a program in the active list for %s through its last evening", async (_label, user) => {
        const lastDay = new Date("2026-06-01T00:00:00Z");
        // 19:30 in Chicago on the last day, already the next day in UTC.
        jest.useFakeTimers({ now: new Date("2026-06-02T00:30:00Z"), doNotFake: ["setTimeout", "clearTimeout", "setImmediate", "nextTick", "queueMicrotask"] });
        try {
            jest.mocked(orgToday).mockImplementationOnce(async () => calendarDayIn(new Date(), "America/Chicago"));
            const { status } = await catalog(user, "?active=true");
            expect(status).toBe(200);
            const conditions = { AND: expect.arrayContaining([{ endAt: { gte: lastDay } }]) };
            expect(whereOf(0)).toEqual(user ? { AND: [{ OR: [OWN_IN_PLANNING, conditions] }] } : conditions);
        } finally {
            jest.useRealTimers();
        }
    });

    it.each([
        ["the active list first", ["?active=true", ""]],
        ["the full list first", ["", "?active=true"]],
    ])("gives signed-out visitors the list they asked for when one asks for %s", async (_label, queries) => {
        const ended = { ...dbRow(), id: 10, endAt: new Date("2026-05-01T00:00:00Z") };
        findMany.mockImplementation(async ({ where, select }: Select & { where: unknown }) => {
            if (select?._count) return [];
            return JSON.stringify(where).includes("endAt") ? [dbRow()] : [ended, dbRow()];
        });
        const expected: Record<string, number[]> = { "?active=true": [11], "": [10, 11] };
        // The second pass is served from the cache.
        for (const query of [...queries, ...queries]) {
            const { body } = await catalog(null, query);
            expect(body.map((row) => row.id)).toEqual(expected[query]);
        }
        const listReads = findMany.mock.calls.filter(([args]: [Select]) => !args.select?._count);
        expect(listReads).toHaveLength(2);
    });

    it("gives a signed-out visitor the current price once the saved list is old, and the saved one if the read fails", async () => {
        const clock = jest.spyOn(Date, "now");
        const start = Date.now();
        try {
            await catalog(null);
            findMany.mockImplementation(async ({ select }: Select) =>
                select?._count ? [{ id: 11, _count: COUNTS }] : [{ ...dbRow(), nonOrgMemberPriceCents: 9000 }]);

            clock.mockReturnValue(start + 12 * 60 * 60_000);
            expect((await catalog(null)).body[0].nonOrgMemberPriceCents).toBe(9000);

            findMany.mockRejectedValue(new Error("db down"));
            clock.mockReturnValue(start + 24 * 60 * 60_000);
            const { status, body } = await catalog(null);
            expect(status).toBe(200);
            expect(body[0].nonOrgMemberPriceCents).toBe(9000);
        } finally {
            clock.mockRestore();
        }
    });

    it("never sends leadMentorNotificationSettings to the Board", async () => {
        const { status, body } = await catalog({ id: 5, isBoardMember: true });
        expect(status).toBe(200);
        expect(Object.keys(body[0]).sort()).toEqual([...CATALOG_FIELDS, "enrollmentClosedBy", "viewerAdministers", "_count"].sort());
    });

    it("leaves _count off when the live counts do not answer", async () => {
        findMany.mockImplementation(async ({ select }: Select) => {
            if (select?._count) throw new Error("timeout");
            return [dbRow()];
        });
        const { status, body } = await catalog(null);
        expect(status).toBe(200);
        expect(body[0]).not.toHaveProperty("_count");
        expect(body[0].enrollmentClosedBy).toBeNull();
    });

    it("drops ended programs only when asked for active ones", async () => {
        await catalog({ id: 5 });
        expect(JSON.stringify(whereOf(0))).not.toContain("endAt");
        findMany.mockClear();

        await catalog({ id: 5 }, "?active=true");
        expect(JSON.stringify(whereOf(0))).toContain("endAt");
    });

    it("answers a failed read with its own message", async () => {
        findMany.mockRejectedValue(new Error("db down"));
        const { status, body } = await catalog({ id: 5 });
        expect(status).toBe(500);
        expect(body).toEqual({ error: "Failed to fetch programs" });
    });
});
