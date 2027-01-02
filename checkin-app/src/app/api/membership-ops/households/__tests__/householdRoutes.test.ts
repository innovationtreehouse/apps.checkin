/**
 * @jest-environment node
 *
 * The households GET selects only the columns its pages read, and every
 * household-editing route refuses an archived household.
 */

import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { GET } from "@/app/api/membership-ops/households/route";
import { PATCH as settingsPATCH } from "@/app/api/household/settings/route";
import { PATCH as householdPATCH } from "@/app/api/membership-ops/households/[id]/route";
import { PUT as participantPUT } from "@/app/api/membership-ops/people/[id]/route";
import { POST as reassignPOST } from "@/app/api/membership-ops/people/[id]/household/route";
import { ArchivedHouseholdError, lockLiveHouseholds } from "@/lib/household/archiveGuard";
import { householdCheckStandings } from "@/lib/membership/checkStanding";
import { yearVariantId } from "@/lib/membership/payment";
import { withArchivedHouseholds } from "@/lib/household/archived";
import { logBackendError } from "@/lib/logger";
import { refuseSelfGrant } from "@/lib/membership/selfGrantGuard";

// The archived-household guard has its own tests; here every household is live.
jest.mock("@/lib/household/archiveGuard", () => ({
    ...jest.requireActual("@/lib/household/archiveGuard"),
    lockLiveHouseholds: jest.fn(),
    lockLiveHouseholdsOf: jest.fn(),
}));

jest.mock("@/lib/household/archived", () => {
    const actual = jest.requireActual("@/lib/household/archived");
    return { ...actual, withArchivedHouseholds: jest.fn(actual.withArchivedHouseholds) };
});
jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/logger", () => ({ logger: { error: jest.fn() }, logBackendError: jest.fn() }));
jest.mock("@/lib/membership/checkGate", () => ({ refreshCheckGates: jest.fn().mockResolvedValue(undefined) }));
jest.mock("@/lib/membership/selfGrantGuard", () => ({ refuseSelfGrant: jest.fn().mockResolvedValue(false), findSelfGrantRefusal: jest.fn().mockResolvedValue(null), recordSelfGrantRefusal: jest.fn(), SELF_GRANT_REFUSAL_MESSAGE: "refused" }));
jest.mock("@/lib/roles", () => ({ ...jest.requireActual("@/lib/roles"), lockBoardRoles: jest.fn() }));
jest.mock("@/lib/membership/householdStatus", () => ({
    ...jest.requireActual("@/lib/membership/householdStatus"),
    lockAndFindDeniedHousehold: jest.fn().mockResolvedValue(null),
}));
jest.mock("@/lib/membership/checkStanding", () => ({
    ...jest.requireActual("@/lib/membership/checkStanding"),
    householdCheckStandings: jest.fn().mockResolvedValue({ members: [], awaitingNaming: false }),
}));
jest.mock("@/lib/membership/payment", () => ({
    ...jest.requireActual("@/lib/membership/payment"),
    yearVariantId: jest.fn(),
}));
jest.mock("@/lib/prisma", () => {
    const household = { findUnique: jest.fn(), findMany: jest.fn(), update: jest.fn() };
    const orgMembership = { findUnique: jest.fn(), update: jest.fn() };
    const tx = {
        household,
        orgMembership,
        person: { update: jest.fn(), updateMany: jest.fn(), findUnique: jest.fn(), findUniqueOrThrow: jest.fn(), findMany: jest.fn().mockResolvedValue([]), count: jest.fn() },
        auditLog: { create: jest.fn() },
        emergencyContact: { findMany: jest.fn().mockResolvedValue([]), update: jest.fn() },
        account: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        personMailAlias: { findMany: jest.fn().mockResolvedValue([]) },
        emailOutbox: { updateMany: jest.fn() },
        $executeRaw: jest.fn(),
        $queryRaw: jest.fn().mockResolvedValue([]),
    };
    return {
        __esModule: true,
        default: {
            household,
            orgMembership,
            boardSettings: { findUnique: jest.fn().mockResolvedValue(null) },
            orgMembershipProcess: { findMany: jest.fn().mockResolvedValue([]), groupBy: jest.fn().mockResolvedValue([]) },
            person: { findUnique: jest.fn() },
            auditLog: { create: jest.fn(), findMany: jest.fn() },
            $transaction: jest.fn((fn: (t: typeof tx) => unknown) => fn(tx)),
            tx,
        },
    };
});

const HOUSEHOLD = { id: 10, name: "Test Household", line1: null, line2: null, city: null, state: null, postalCode: null };
const SYSADMIN_ONLY = { isSysadmin: true };
const mockSession = getServerSession as jest.Mock;
const db = prisma as unknown as {
    household: { findUnique: jest.Mock; findMany: jest.Mock; update: jest.Mock };
    orgMembership: { findUnique: jest.Mock; update: jest.Mock };
    person: { findUnique: jest.Mock };
    boardSettings: { findUnique: jest.Mock };
    orgMembershipProcess: { findMany: jest.Mock; groupBy: jest.Mock };
    auditLog: { findMany: jest.Mock };
    tx: { auditLog: { create: jest.Mock }; emergencyContact: { findMany: jest.Mock; update: jest.Mock }; $queryRaw: jest.Mock; person: { update: jest.Mock; updateMany: jest.Mock; findUnique: jest.Mock; findUniqueOrThrow: jest.Mock; findMany: jest.Mock; count: jest.Mock } };
};

function signIn(user: Record<string, unknown>) {
    mockSession.mockResolvedValue({ user: { id: 99, isSysadmin: false, isBoardMember: false, isKeyholder: false, isBackgroundCheckReviewer: false, isOperations: false, ...user } });
}

function request(url: string, method = "GET", body?: unknown) {
    return new Request(url, { method, headers: { cookie: "x=1" }, ...(body !== undefined && { body: JSON.stringify(body) }) }) as unknown as NextRequest;
}

beforeEach(() => jest.clearAllMocks());

describe("GET /api/membership-ops/households", () => {
    it("selects the detail columns the household page and Edit Info modal read", async () => {
        signIn({ isBoardMember: true });
        db.household.findUnique.mockResolvedValue({ ...HOUSEHOLD, archivedAt: null, householdMembers: [], orgMembership: null, emergencyContacts: [] });
        const res = await GET(request("http://localhost/api/membership-ops/households?id=10"));
        expect(res.status).toBe(200);

        const args = db.household.findUnique.mock.calls[0][0];
        expect(args).not.toHaveProperty("include");
        expect(Object.keys(args.select).sort()).toEqual(
            ["archivedAt", "city", "emergencyContacts", "householdMembers", "id", "line1", "line2", "name", "orgMembership", "postalCode", "state"],
        );
        expect(args.select.orgMembership).toEqual({ select: { id: true, status: true, memberSince: true, isVolunteerFamily: true } });
    });

    it("sends the shown contact's name, phone and email", async () => {
        signIn({ isBoardMember: true });
        const contact = { name: "Aunt May", phone: "555-555-2000", email: "may@example.com" };
        db.household.findUnique.mockResolvedValue({ ...HOUSEHOLD, archivedAt: null, householdMembers: [], orgMembership: null, emergencyContacts: [contact] });
        const body = await (await GET(request("http://localhost/api/membership-ops/households?id=10"))).json();
        expect(db.household.findUnique.mock.calls[0][0].select.emergencyContacts.select).toEqual({ name: true, phone: true, email: true });
        expect(body.household).toMatchObject({ emergencyContactName: "Aunt May", emergencyContactPhone: "555-555-2000", emergencyContactEmail: "may@example.com" });
    });

    it("flags only a disputed member, and sends nothing about the review", async () => {
        signIn({ isBoardMember: true });
        const member = (id: number) => ({ id, name: `P${id}`, email: null, isHouseholdLead: true, lastBackgroundCheck: null, dateOfBirth: null, programParticipants: [] });
        db.household.findUnique.mockResolvedValue({ ...HOUSEHOLD, archivedAt: null, householdMembers: [member(1), member(2)], orgMembership: null, emergencyContacts: [] });
        (householdCheckStandings as jest.Mock).mockResolvedValueOnce({
            members: [{ personId: 1, isHouseholdLead: true, standing: "DISPUTED", disputing: [{ id: 7 }] }, { personId: 2, isHouseholdLead: true, standing: "NONE", disputing: [] }],
            awaitingNaming: false,
        });
        const body = await (await GET(request("http://localhost/api/membership-ops/households?id=10"))).json();
        expect(body.household.householdMembers.map((m: { id: number; disputed: boolean }) => [m.id, m.disputed])).toEqual([[1, true], [2, false]]);
        expect(JSON.stringify(body)).not.toMatch(/disputing|standing/);
    });

    it("reads the viewer's own household as undisputed", async () => {
        signIn({ isBoardMember: true });
        (prisma.person.findUnique as jest.Mock).mockResolvedValueOnce({ householdId: 10 });
        db.household.findUnique.mockResolvedValue({ ...HOUSEHOLD, id: 10, archivedAt: null, householdMembers: [{ id: 1, name: "P1", email: null, isHouseholdLead: true, lastBackgroundCheck: null, dateOfBirth: null, programParticipants: [] }], orgMembership: null, emergencyContacts: [] });
        (householdCheckStandings as jest.Mock).mockResolvedValueOnce({ members: [{ personId: 1, isHouseholdLead: true, standing: "DISPUTED", disputing: [{ id: 7 }] }], awaitingNaming: false });
        const body = await (await GET(request("http://localhost/api/membership-ops/households?id=10"))).json();
        expect(body.household.householdMembers[0].disputed).toBe(false);
        expect(prisma.person.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 99 } }));
    });

    it("selects only the list columns the households page and pickers read", async () => {
        signIn({ isBoardMember: true });
        db.household.findMany.mockResolvedValue([{ id: 10, name: "Test Household", householdMembers: [], orgMembership: { status: "ACTIVE", memberSince: null, processes: [] } }]);
        const res = await GET(request("http://localhost/api/membership-ops/households"));
        expect(res.status).toBe(200);

        const args = db.household.findMany.mock.calls[0][0];
        expect(args).not.toHaveProperty("include");
        expect(Object.keys(args.select).sort()).toEqual(["archivedAt", "householdMembers", "id", "name", "orgMembership"]);
        expect(Object.keys(args.select.orgMembership.select).sort()).toEqual(["id", "memberSince", "notRenewingYear", "processes", "status"]);
        const [row] = (await res.json()).households;
        expect(Object.keys(row).sort()).toEqual(["applicationStep", "awaitingPayment", "awaitingPaymentYear", "bgValidUntil", "householdMembers", "id", "lastRevoke", "name", "notRenewing", "orgMembership", "reactivatesYear", "settledForComingYear", "validUntil"]);
        expect(row.orgMembership).toEqual({ status: "ACTIVE", memberSince: null });
        expect(row.notRenewing).toBeNull();
    });

    it("lists live households only by default, and archived ones too with includeArchived=1", async () => {
        signIn({ isBoardMember: true });
        db.household.findMany.mockResolvedValue([{ id: 10, name: "Gone", archivedAt: new Date("2026-11-01T00:00:00Z"), householdMembers: [], orgMembership: null }]);

        await GET(request("http://localhost/api/membership-ops/households"));
        expect(withArchivedHouseholds).not.toHaveBeenCalled();

        const res = await GET(request("http://localhost/api/membership-ops/households?includeArchived=1"));
        expect(res.status).toBe(200);
        expect(withArchivedHouseholds).toHaveBeenCalledTimes(1);
        expect((await res.json()).households[0].archivedAt).toBe("2026-11-01T00:00:00.000Z");
    });

    it("names the step of a household's newest application when it is before payment", async () => {
        signIn({ isBoardMember: true });
        db.household.findMany.mockResolvedValue([
            { id: 10, name: "Intake", householdMembers: [], orgMembership: { id: 1, status: "NONE", memberSince: null, notRenewingYear: null, processes: [] } },
            { id: 11, name: "Payable", householdMembers: [], orgMembership: { id: 2, status: "ACTIVE", memberSince: null, notRenewingYear: null, processes: [{ id: 21, status: "PENDING_PAYMENT" }] } },
            { id: 12, name: "Nothing open", householdMembers: [], orgMembership: { id: 3, status: "ACTIVE", memberSince: null, notRenewingYear: null, processes: [] } },
        ]);
        db.orgMembershipProcess.findMany.mockResolvedValue([
            { orgMembershipId: 2, status: "PENDING_PAYMENT" },
            { orgMembershipId: 1, status: "INTAKE" },
            { orgMembershipId: 2, status: "PENDING_EXTERNAL_ACTION" },
        ]);
        const body = await (await GET(request("http://localhost/api/membership-ops/households"))).json();
        expect(body.households.map((h: { name: string; applicationStep: string | null }) => [h.name, h.applicationStep])).toEqual([
            ["Intake", "INTAKE"], ["Payable", null], ["Nothing open", null],
        ]);
        expect(db.orgMembershipProcess.findMany.mock.calls[0][0]).toMatchObject({ where: { orgMembershipId: { in: [1, 2, 3] } }, orderBy: { id: "desc" } });
    });

    it.each([
        ["no store product", null, "2026-2027"],
        ["a store product", "gid://variant/2026", null],
    ])("with %s for the live year, says which year can't be renewed into", async (_case, variant, missing) => {
        signIn({ isBoardMember: true });
        jest.useFakeTimers({ now: new Date(Date.UTC(2026, 9, 1)), doNotFake: ["nextTick", "setImmediate"] });
        try {
            db.boardSettings.findUnique.mockResolvedValueOnce({ orgMembershipYearBoundary: new Date(Date.UTC(2020, 8, 1)), bgRecheckMonths: 0 });
            (yearVariantId as jest.Mock).mockResolvedValueOnce(variant);
            db.household.findMany.mockResolvedValue([]);
            const body = await (await GET(request("http://localhost/api/membership-ops/households"))).json();
            expect(body.renewalProductMissing).toBe(missing);
        } finally {
            jest.useRealTimers();
        }
    });

    it("labels a household that said it won't renew into the noted year, with the date it said so", async () => {
        signIn({ isBoardMember: true });
        jest.useFakeTimers({ now: new Date(Date.UTC(2026, 6, 15)), doNotFake: ["nextTick", "setImmediate"] });
        try {
            db.boardSettings.findUnique.mockResolvedValueOnce({ orgMembershipYearBoundary: new Date(Date.UTC(2020, 8, 1)), bgRecheckMonths: 0 });
            const said = new Date(Date.UTC(2026, 6, 3));
            db.auditLog.findMany.mockResolvedValueOnce([
                { affectedEntityId: 9, timestamp: new Date(Date.UTC(2025, 6, 3)), newData: { notRenewingYear: 2025 } },
                { affectedEntityId: 9, timestamp: said, newData: { notRenewingYear: 2026 } },
                { affectedEntityId: 9, timestamp: new Date(Date.UTC(2026, 6, 4)), newData: { status: "ACTIVE" } },
            ]);
            db.household.findMany.mockResolvedValue([
                { id: 10, name: "Noted", householdMembers: [], orgMembership: { id: 9, status: "ACTIVE", memberSince: null, notRenewingYear: 2026, processes: [] } },
                { id: 11, name: "Old note", householdMembers: [], orgMembership: { id: 8, status: "ACTIVE", memberSince: null, notRenewingYear: 2025, processes: [] } },
            ]);
            const res = await GET(request("http://localhost/api/membership-ops/households"));
            const [noted, old] = (await res.json()).households;
            expect(noted.notRenewing).toEqual({ year: 2026, since: said.toISOString() });
            expect(noted.orgMembership).toEqual({ status: "ACTIVE", memberSince: null });
            expect(old.notRenewing).toBeNull();
            expect(db.auditLog.findMany.mock.calls[0][0].where).toMatchObject({ tableName: "OrgMembership", affectedEntityId: { in: [9] } });
        } finally {
            jest.useRealTimers();
        }
    });

    it("shows a lapsed household valid until the end of the last year it paid for, and a paid-up one through the live year", async () => {
        signIn({ isBoardMember: true });
        jest.useFakeTimers({ now: new Date(Date.UTC(2026, 10, 30)), doNotFake: ["nextTick", "setImmediate"] });
        try {
            db.boardSettings.findUnique.mockResolvedValueOnce({ orgMembershipYearBoundary: new Date(Date.UTC(2020, 8, 1)), bgRecheckMonths: 0 });
            db.household.findMany.mockResolvedValue([
                { id: 10, name: "Lapsed two years", householdMembers: [], orgMembership: { id: 1, status: "ACTIVE", memberSince: null, notRenewingYear: null, processes: [] } },
                { id: 11, name: "Lapsed this year", householdMembers: [], orgMembership: { id: 2, status: "ACTIVE", memberSince: null, notRenewingYear: null, processes: [] } },
                { id: 12, name: "Paid up", householdMembers: [], orgMembership: { id: 3, status: "ACTIVE", memberSince: null, notRenewingYear: null, processes: [{ id: 31, status: "ACTIVE" }] } },
            ]);
            db.orgMembershipProcess.groupBy.mockResolvedValueOnce([
                { orgMembershipId: 1, _max: { appliesToYear: 2024 } },
                { orgMembershipId: 2, _max: { appliesToYear: 2025 } },
            ]);
            const body = await (await GET(request("http://localhost/api/membership-ops/households"))).json();
            expect(body.households.map((h: { name: string; validUntil: string }) => [h.name, h.validUntil])).toEqual([
                ["Lapsed two years", "2025-09-01T00:00:00.000Z"],
                ["Lapsed this year", "2026-09-01T00:00:00.000Z"],
                ["Paid up", "2027-09-01T00:00:00.000Z"],
            ]);
            expect(db.orgMembershipProcess.groupBy.mock.calls[0][0].where.orgMembershipId).toEqual({ in: [1, 2] });
        } finally {
            jest.useRealTimers();
        }
    });
});

describe("GET /api/membership-ops/households gate", () => {
    it("refuses an anonymous caller with 401", async () => {
        mockSession.mockResolvedValue(null);
        const res = await GET(request("http://localhost/api/membership-ops/households"));
        expect(res.status).toBe(401);
        expect(db.household.findMany).not.toHaveBeenCalled();
    });

    it("refuses a caller who is neither sysadmin nor board the archived list with 403", async () => {
        signIn({ isKeyholder: true, isOperations: true });
        const res = await GET(request("http://localhost/api/membership-ops/households?includeArchived=1"));
        expect(res.status).toBe(403);
        expect(db.household.findMany).not.toHaveBeenCalled();
    });

    it("refuses a caller who is neither sysadmin nor board with 403", async () => {
        signIn({ isKeyholder: true, isOperations: true });
        const res = await GET(request("http://localhost/api/membership-ops/households?id=10"));
        expect(res.status).toBe(403);
        expect(db.household.findUnique).not.toHaveBeenCalled();
    });
});

describe("admin routes returning a Household row", () => {
    it("PATCH /api/membership-ops/households/[id]", async () => {
        signIn(SYSADMIN_ONLY);
        db.household.findUnique.mockResolvedValue(HOUSEHOLD);
        db.household.update.mockResolvedValue({ ...HOUSEHOLD, name: "Renamed" });
        const res = await householdPATCH(request("http://localhost/api/membership-ops/households/10", "PATCH", { name: "Renamed" }), { params: Promise.resolve({ id: "10" }) });
        expect(res.status).toBe(200);
        const { household } = await res.json();
        expect(household.name).toBe("Renamed");
    });

    it("PATCH /api/membership-ops/households/[id] answers 409 when the household was archived mid-edit", async () => {
        signIn(SYSADMIN_ONLY);
        db.household.findUnique.mockResolvedValue(HOUSEHOLD);
        (lockLiveHouseholds as jest.Mock).mockRejectedValueOnce(new ArchivedHouseholdError());
        const res = await householdPATCH(request("http://localhost/api/membership-ops/households/10", "PATCH", { name: "Renamed" }), { params: Promise.resolve({ id: "10" }) });
        expect(res.status).toBe(409);
        expect(db.household.update).not.toHaveBeenCalled();
    });

    it.each([true, false])("PATCH /api/membership-ops/households/[id] refuses to set a denied household's Volunteer Family mark to %s", async (isVolunteerFamily) => {
        signIn(SYSADMIN_ONLY);
        db.household.findUnique.mockResolvedValue(HOUSEHOLD);
        db.orgMembership.findUnique.mockResolvedValue({ id: 30, status: "DENIED", memberSince: new Date(), isVolunteerFamily: !isVolunteerFamily });
        const res = await householdPATCH(request("http://localhost/api/membership-ops/households/10", "PATCH", { isVolunteerFamily }), { params: Promise.resolve({ id: "10" }) });
        expect(res.status).toBe(409);
        expect((await res.json()).error).toMatch(/denied membership/);
        expect(db.orgMembership.update).not.toHaveBeenCalled();
    });

    it("PATCH /api/membership-ops/households/[id] refuses the mark when a deny lands before the row lock", async () => {
        signIn(SYSADMIN_ONLY);
        db.household.findUnique.mockResolvedValue(HOUSEHOLD);
        db.orgMembership.findUnique.mockResolvedValue({ id: 30, status: "ACTIVE", memberSince: new Date(), isVolunteerFamily: false });
        db.tx.$queryRaw.mockResolvedValueOnce([{ status: "DENIED" }]);
        const res = await householdPATCH(request("http://localhost/api/membership-ops/households/10", "PATCH", { isVolunteerFamily: true }), { params: Promise.resolve({ id: "10" }) });
        expect(res.status).toBe(409);
        expect((await res.json()).error).toMatch(/denied membership/);
        expect(db.orgMembership.update).not.toHaveBeenCalled();
    });

    it("PATCH /api/membership-ops/households/[id] sets a revoked household's Volunteer Family mark", async () => {
        signIn(SYSADMIN_ONLY);
        db.household.findUnique.mockResolvedValue(HOUSEHOLD);
        db.orgMembership.findUnique.mockResolvedValue({ id: 30, status: "REVOKED", memberSince: new Date(), isVolunteerFamily: false });
        const res = await householdPATCH(request("http://localhost/api/membership-ops/households/10", "PATCH", { isVolunteerFamily: true }), { params: Promise.resolve({ id: "10" }) });
        expect(res.status).toBe(200);
        expect(db.orgMembership.update).toHaveBeenCalledWith({ where: { id: 30 }, data: { isVolunteerFamily: true } });
    });

    it("PUT /api/membership-ops/people/[id]", async () => {
        signIn(SYSADMIN_ONLY);
        db.person.findUnique.mockResolvedValue({ name: "Old", nickname: null, email: null, phone: null, dateOfBirth: null, isDeclaredAdult: true, lastBackgroundCheck: null, householdId: 10, isHouseholdLead: true });
        db.tx.person.update.mockResolvedValue({ id: 5, name: "New", household: HOUSEHOLD });
        const res = await participantPUT(request("http://localhost/api/membership-ops/people/5", "PUT", { name: "New" }), { params: Promise.resolve({ id: "5" }) });
        expect(res.status).toBe(200);
        const { participant } = await res.json();
        expect(participant.household.id).toBe(10);
    });

    it("PUT /api/membership-ops/people/[id] saves a Board member's name and phone change for their own household", async () => {
        signIn({ isBoardMember: true });
        db.person.findUnique.mockResolvedValue({ name: "Old", nickname: null, email: "kin@example.com", phone: null, dateOfBirth: null, isDeclaredAdult: true, ageToCome: null, householdId: 10 });
        db.tx.person.update.mockResolvedValue({ id: 5, name: "New", household: HOUSEHOLD });
        // The own-household check would refuse this edit if the route asked it.
        jest.mocked(refuseSelfGrant).mockResolvedValue(true);
        try {
            const res = await participantPUT(request("http://localhost/api/membership-ops/people/5", "PUT", { name: "New", email: "kin@example.com", phone: "555-555-0100" }), { params: Promise.resolve({ id: "5" }) });
            expect(res.status).toBe(200);
        } finally {
            jest.mocked(refuseSelfGrant).mockResolvedValue(false);
        }
        expect(db.tx.person.update.mock.calls[0][0]).toMatchObject({ where: { id: 5 }, data: { name: "New", phone: expect.stringContaining("0100") } });
    });

    it("PUT /api/membership-ops/people/[id] closes an adult's open household question when their email changes, and only then", async () => {
        signIn({ isBoardMember: true });
        db.person.findUnique.mockResolvedValue({ name: "Ana", nickname: null, email: "old@example.com", phone: null, dateOfBirth: null, isDeclaredAdult: true, ageToCome: null, householdId: 10 });
        db.tx.person.update.mockResolvedValue({ id: 5, name: "Ana", email: "new@example.com", household: HOUSEHOLD });
        const put = (body: unknown) => participantPUT(request("http://localhost/api/membership-ops/people/5", "PUT", body), { params: Promise.resolve({ id: "5" }) });

        expect((await put({ name: "Ana B" })).status).toBe(200);
        expect(db.tx.person.update.mock.calls[0][0].data).not.toHaveProperty("householdJoinPending");

        expect((await put({ email: "new@example.com", emailChangeReason: "Asked by phone" })).status).toBe(200);
        expect(db.tx.person.update.mock.calls[1][0].data).toMatchObject({ email: "new@example.com", householdJoinPending: false });
    });

    it("POST /api/membership-ops/people/[id]/household", async () => {
        signIn(SYSADMIN_ONLY);
        db.person.findUnique.mockResolvedValue({ id: 5, name: "Mover", householdId: 20 });
        db.household.findUnique.mockResolvedValue(HOUSEHOLD);
        db.tx.person.findUnique.mockResolvedValue({ householdId: 20, isHouseholdLead: false });
        db.tx.person.count.mockResolvedValue(1);
        db.tx.person.updateMany.mockResolvedValue({ count: 1 });
        db.tx.person.findUniqueOrThrow.mockResolvedValue({ id: 5, name: "Mover", householdId: 10, isHouseholdLead: false, household: HOUSEHOLD });
        const res = await reassignPOST(request("http://localhost/api/membership-ops/people/5/household", "POST", { householdId: 10 }), { params: Promise.resolve({ id: "5" }) });
        expect(res.status).toBe(200);
        const { participant } = await res.json();
        expect(participant.household.id).toBe(10);
    });

    it("POST /api/membership-ops/people/[id]/household refuses moving the household's only lead while others live there", async () => {
        signIn(SYSADMIN_ONLY);
        db.person.findUnique.mockResolvedValue({ id: 5, name: "Mover", householdId: 20 });
        db.household.findUnique.mockResolvedValue(HOUSEHOLD);
        db.tx.person.findUnique.mockResolvedValue({ householdId: 20, isHouseholdLead: true });
        db.tx.person.count.mockImplementation(({ where }: { where: { isHouseholdLead?: boolean } }) => Promise.resolve(where.isHouseholdLead ? 1 : 2));
        const res = await reassignPOST(request("http://localhost/api/membership-ops/people/5/household", "POST", { householdId: 10 }), { params: Promise.resolve({ id: "5" }) });
        expect(res.status).toBe(409);
        expect(db.tx.person.updateMany).not.toHaveBeenCalled();
        expect(db.tx.person.update).not.toHaveBeenCalled();
    });

    it("POST /api/membership-ops/people/[id]/household refuses a move into a household with no lead", async () => {
        signIn(SYSADMIN_ONLY);
        db.person.findUnique.mockResolvedValue({ id: 5, name: "Mover", householdId: 20 });
        db.household.findUnique.mockResolvedValue(HOUSEHOLD);
        db.tx.person.count.mockResolvedValue(0);
        const res = await reassignPOST(request("http://localhost/api/membership-ops/people/5/household", "POST", { householdId: 10 }), { params: Promise.resolve({ id: "5" }) });
        expect(res.status).toBe(409);
        expect((await res.json()).error).toMatch(/no lead.*new household of their own/);
        expect(db.tx.person.count).toHaveBeenCalledWith({ where: { householdId: 10, isHouseholdLead: true } });
        expect(db.tx.person.updateMany).not.toHaveBeenCalled();
    });
});

describe("PATCH /api/membership-ops/households/[id] — emergency contact", () => {
    const FLAGGED = { id: 1, householdId: 10, name: "Aunt May", phone: "555-555-2000", email: "may@example.com", relationship: "Aunt", priority: 0, conflictParticipantId: 5 };
    const patch = (body: unknown) => {
        signIn({ isBoardMember: true });
        db.household.findUnique.mockResolvedValue(HOUSEHOLD);
        db.household.update.mockResolvedValue(HOUSEHOLD);
        db.tx.emergencyContact.findMany.mockResolvedValueOnce([FLAGGED]);
        return householdPATCH(request("http://localhost/api/membership-ops/households/10", "PATCH", body), { params: Promise.resolve({ id: "10" }) });
    };

    it("records the contact it wrote over, though that one didn't count", async () => {
        db.tx.emergencyContact.update.mockImplementationOnce(async ({ data }) => ({ ...FLAGGED, ...data }));
        const res = await patch({ emergencyContactName: "Uncle Ben", emergencyContactPhone: "555-555-3000" });
        expect(res.status).toBe(200);
        const { oldData, newData } = db.tx.auditLog.create.mock.calls[0][0].data;
        expect(oldData).toMatchObject({ emergencyContactName: "Aunt May", emergencyContactPhone: "555-555-2000", emergencyContactEmail: "may@example.com", emergencyContactRelationship: "Aunt" });
        expect(newData).toEqual({ emergencyContactName: "Uncle Ben", emergencyContactPhone: "555-555-3000", emergencyContactEmail: null, emergencyContactRelationship: null });
    });

    it("saves the email it is sent, and audits it before and after", async () => {
        db.tx.emergencyContact.update.mockImplementationOnce(async ({ data }) => ({ ...FLAGGED, ...data }));
        const res = await patch({ emergencyContactName: "Uncle Ben", emergencyContactPhone: "555-555-3000", emergencyContactEmail: "ben@example.com" });
        expect(res.status).toBe(200);
        const { oldData, newData } = db.tx.auditLog.create.mock.calls[0][0].data;
        expect(oldData.emergencyContactEmail).toBe("may@example.com");
        expect(newData.emergencyContactEmail).toBe("ben@example.com");
    });

    it("answers 400 to a malformed email", async () => {
        const res = await patch({ emergencyContactName: "Uncle Ben", emergencyContactPhone: "555-555-3000", emergencyContactEmail: "ben@example" });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe("Enter a valid email address.");
        expect(db.tx.emergencyContact.update).not.toHaveBeenCalled();
    });

    it("answers 400 to a half-filled contact", async () => {
        const res = await patch({ name: "Test Household", emergencyContactName: "Uncle Ben", emergencyContactPhone: "" });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe("An emergency contact needs both a name and a phone number.");
        expect(db.tx.auditLog.create).not.toHaveBeenCalled();
    });

    it.each(["", "   "])("refuses a blank household name (%j) and saves no contact sent with it", async (name) => {
        signIn({ isBoardMember: true });
        db.household.findUnique.mockResolvedValue(HOUSEHOLD);
        const res = await householdPATCH(
            request("http://localhost/api/membership-ops/households/10", "PATCH", { name, emergencyContactName: "Uncle Ben", emergencyContactPhone: "555-555-3000" }),
            { params: Promise.resolve({ id: "10" }) },
        );
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe("Household name cannot be empty");
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it("saves the other fields when the contact fields stay blank", async () => {
        const res = await patch({ name: "Renamed", emergencyContactName: "", emergencyContactPhone: "" });
        expect(res.status).toBe(200);
        expect(db.tx.emergencyContact.update).not.toHaveBeenCalled();
        expect(db.tx.auditLog.create.mock.calls[0][0].data.newData).toEqual({ name: "Renamed" });
    });
});

describe("PUT /api/membership-ops/people/[id] — emergency contacts", () => {
    it("flags the household's contact the edited person now matches", async () => {
        signIn(SYSADMIN_ONLY);
        db.person.findUnique.mockResolvedValue({ name: "Old", nickname: null, email: null, phone: null, dateOfBirth: null, isDeclaredAdult: true, householdId: 10 });
        db.tx.person.update.mockResolvedValue({ id: 5, name: "Old", phone: "555-555-2000", householdId: 10, household: HOUSEHOLD });
        db.tx.person.findMany.mockResolvedValueOnce([{ id: 5, name: "Old", phone: "555-555-2000", email: null }]);
        db.tx.emergencyContact.findMany.mockResolvedValueOnce([{ id: 1, name: "Aunt May", phone: "555-555-2000", email: null, conflictParticipantId: null }]);
        const res = await participantPUT(request("http://localhost/api/membership-ops/people/5", "PUT", { phone: "555-555-2000" }), { params: Promise.resolve({ id: "5" }) });
        expect(res.status).toBe(200);
        expect(db.tx.emergencyContact.update).toHaveBeenCalledWith({ where: { id: 1 }, data: expect.objectContaining({ conflictParticipantId: 5 }) });
    });

    it("clears the flag on the household's contact the edited person no longer matches", async () => {
        signIn(SYSADMIN_ONLY);
        db.person.findUnique.mockResolvedValue({ name: "Old", nickname: null, email: null, phone: "555-555-2000", dateOfBirth: null, isDeclaredAdult: true, householdId: 10 });
        db.tx.person.update.mockResolvedValue({ id: 5, name: "Old", phone: "555-555-3000", householdId: 10, household: HOUSEHOLD });
        db.tx.person.findMany.mockResolvedValueOnce([{ id: 5, name: "Old", phone: "555-555-3000", email: null }]);
        db.tx.emergencyContact.findMany.mockResolvedValueOnce([{ id: 1, name: "Aunt May", phone: "555-555-2000", email: null, conflictParticipantId: 5 }]);
        const res = await participantPUT(request("http://localhost/api/membership-ops/people/5", "PUT", { phone: "555-555-3000" }), { params: Promise.resolve({ id: "5" }) });
        expect(res.status).toBe(200);
        expect(db.tx.emergencyContact.update).toHaveBeenCalledWith({ where: { id: 1 }, data: { conflictParticipantId: null, conflictedAt: null } });
    });
});

describe("an archived household refuses the change", () => {
    beforeEach(() => (lockLiveHouseholds as jest.Mock).mockRejectedValueOnce(new ArchivedHouseholdError()));

    it("PATCH /api/household/settings", async () => {
        signIn({});
        db.person.findUnique.mockResolvedValue({ householdId: 10, isHouseholdLead: true, isSysadmin: false });
        const res = await settingsPATCH(request("http://localhost/api/household/settings", "PATCH", { emergencyContactName: "Pat Example" }));
        expect(res.status).toBe(409);
        expect(db.household.update).not.toHaveBeenCalled();
    });

    it("PUT /api/membership-ops/people/[id]", async () => {
        signIn(SYSADMIN_ONLY);
        db.person.findUnique.mockResolvedValue({ name: "Old", nickname: null, email: null, phone: null, dateOfBirth: null, isDeclaredAdult: true, lastBackgroundCheck: null, householdId: 10, isHouseholdLead: true });
        const res = await participantPUT(request("http://localhost/api/membership-ops/people/5", "PUT", { name: "New" }), { params: Promise.resolve({ id: "5" }) });
        expect(res.status).toBe(409);
        expect(db.tx.person.update).not.toHaveBeenCalled();
    });

    it("POST /api/membership-ops/people/[id]/household, into or out of it", async () => {
        signIn(SYSADMIN_ONLY);
        db.person.findUnique.mockResolvedValue({ id: 5, name: "Mover", householdId: 20 });
        db.household.findUnique.mockResolvedValue(HOUSEHOLD);
        const res = await reassignPOST(request("http://localhost/api/membership-ops/people/5/household", "POST", { householdId: 10 }), { params: Promise.resolve({ id: "5" }) });
        expect(res.status).toBe(409);
        expect(lockLiveHouseholds).toHaveBeenCalledWith(expect.anything(), [20, 10]);
        expect(db.tx.person.updateMany).not.toHaveBeenCalled();
    });
});

describe("POST /api/membership-ops/people/[id]/household — a move that can't be made", () => {
    const reassign = (id: string, body: unknown) => {
        signIn(SYSADMIN_ONLY);
        return reassignPOST(request(`http://localhost/api/membership-ops/people/${id}/household`, "POST", body), { params: Promise.resolve({ id }) });
    };

    it.each([
        ["a person id that isn't a number", "abc", { householdId: 10 }, 400, "Invalid participant ID: abc"],
        ["neither a household nor a new one", "5", {}, 400, "Must provide either householdId or createNew boolean"],
        ["a person not on file", "6", { householdId: 10 }, 404, "Participant not found"],
        ["a household id that isn't a number", "5", { householdId: "abc" }, 400, "Invalid household ID"],
        ["a household not on file", "5", { householdId: 11 }, 404, "Household not found"],
    ])("refuses %s, naming the problem", async (_case, id, body, status, error) => {
        db.person.findUnique.mockImplementation(({ where }: { where: { id: number } }) => Promise.resolve(where.id === 5 ? { id: 5, name: "Mover", householdId: 20 } : null));
        db.household.findUnique.mockResolvedValue(null);
        const res = await reassign(id, body);
        expect(res.status).toBe(status);
        expect((await res.json()).error).toBe(error);
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it("says the record is gone when the person was merged away before the write", async () => {
        db.person.findUnique.mockResolvedValue({ id: 5, name: "Mover", householdId: 20 });
        db.household.findUnique.mockResolvedValue(HOUSEHOLD);
        db.tx.person.count.mockResolvedValue(1);
        db.tx.person.updateMany.mockResolvedValue({ count: 0 });
        db.tx.person.findUnique.mockResolvedValue(null);
        const res = await reassign("5", { householdId: 10 });
        expect(res.status).toBe(404);
        expect((await res.json()).error).toMatch(/no longer exists.*merged into another/);
        expect(db.tx.auditLog.create).not.toHaveBeenCalled();
    });

    it("logs an unexpected failure for the Board and keeps its details out of the response", async () => {
        const failure = new Error("connection to db-1 lost");
        db.person.findUnique.mockRejectedValueOnce(failure);
        const res = await reassign("5", { householdId: 10 });
        expect(res.status).toBe(500);
        expect((await res.json()).error).toBe("Internal server error");
        expect(logBackendError).toHaveBeenCalledWith(failure, "POST /api/membership-ops/people/[id]/household");
    });
});

describe("PATCH /api/membership-ops/households/[id] — member since", () => {
    const BEFORE = new Date("2024-02-01T00:00:00.000Z");
    const patch = (memberSince: string) => {
        signIn({ isBoardMember: true });
        db.household.findUnique.mockResolvedValue(HOUSEHOLD);
        db.orgMembership.findUnique.mockResolvedValue({ id: 30, status: "ACTIVE", memberSince: BEFORE, isVolunteerFamily: false });
        return householdPATCH(request("http://localhost/api/membership-ops/households/10", "PATCH", { memberSince }), { params: Promise.resolve({ id: "10" }) });
    };

    it("saves the new date, back to the first day allowed, and records the old and new dates", async () => {
        const res = await patch("2023-11-01");
        expect(res.status).toBe(200);
        const after = new Date("2023-11-01T00:00:00.000Z");
        expect(db.orgMembership.update).toHaveBeenCalledWith({ where: { id: 30 }, data: { memberSince: after } });
        expect(db.tx.auditLog.create.mock.calls).toEqual([[{ data: {
            actorId: 99, action: "EDIT", tableName: "OrgMembership", affectedEntityId: 30, secondaryAffectedEntity: 10,
            oldData: { memberSince: BEFORE }, newData: { memberSince: after },
        } }]]);
    });

    it.each([
        ["a date that doesn't exist", "2024-13-01", "Invalid Treehouse Member since date"],
        ["a day its month lacks", "2024-02-31", "Invalid Treehouse Member since date"],
        ["a date before the organization began", "2023-10-31", "Treehouse Member since cannot be before Nov 1, 2023"],
    ])("refuses %s and changes nothing", async (_case, memberSince, error) => {
        const res = await patch(memberSince);
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe(error);
        expect(db.orgMembership.update).not.toHaveBeenCalled();
    });
});

describe("PATCH /api/membership-ops/households/[id] — nothing it can edit", () => {
    const patch = (id: string, body: unknown) => {
        signIn({ isBoardMember: true });
        return householdPATCH(request(`http://localhost/api/membership-ops/households/${id}`, "PATCH", body), { params: Promise.resolve({ id }) });
    };

    it.each([
        ["Member since date", { memberSince: "2024-02-01" }],
        ["Volunteer Family mark", { isVolunteerFamily: true }],
    ])("refuses a %s for a household that never had a membership, and saves no rename sent with it", async (_case, edit) => {
        db.household.findUnique.mockResolvedValue(HOUSEHOLD);
        db.orgMembership.findUnique.mockResolvedValue(null);
        const res = await patch("10", { name: "Renamed", ...edit });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe("Household has no membership record");
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it("answers 404 for a household that isn't there", async () => {
        db.household.findUnique.mockResolvedValue(null);
        expect((await patch("404", { name: "Renamed" })).status).toBe(404);
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });
});
