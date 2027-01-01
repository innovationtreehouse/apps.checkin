/**
 * @jest-environment node
 *
 * A staff add into an existing household re-checks that household's emergency contacts in the
 * add's transaction and returns the warning. It asks before adding a second person of one name to
 * the household, after every other refusal.
 */

import type { NextRequest } from "next/server";
import { SAME_NAME_CODE } from "@checkin/component-kit/sameName";
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { POST } from "@/app/api/membership-ops/people/route";
import { reconcileAndWarn } from "@/lib/emergencyContacts/service";
import { ArchivedHouseholdError, lockLiveHouseholds } from "@/lib/household/archiveGuard";
import { isTreehouseHousehold } from "@/lib/household/treehouseAccount";
import { lockAndFindDeniedHousehold } from "@/lib/membership/householdStatus";
import { findSelfGrantRefusal } from "@/lib/membership/selfGrantGuard";
import { createInOwnHousehold } from "@/lib/person/ownHousehold";

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/logger", () => ({ logBackendError: jest.fn(), logger: { error: jest.fn() } }));
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        person: { findUnique: jest.fn(), create: jest.fn() },
        $transaction: jest.fn(),
    },
}));
jest.mock("@/lib/appSettings", () => ({ ...jest.requireActual("@/lib/appSettings"), orgToday: jest.fn().mockResolvedValue(new Date("2026-12-12")) }));
jest.mock("@/lib/roles", () => ({ ...jest.requireActual("@/lib/roles"), lockBoardRoles: jest.fn() }));
jest.mock("@/lib/membership/householdStatus", () => ({ ...jest.requireActual("@/lib/membership/householdStatus"), lockAndFindDeniedHousehold: jest.fn().mockResolvedValue(null), raiseDeniedHouseholdActivity: jest.fn() }));
jest.mock("@/lib/household/archiveGuard", () => ({ ...jest.requireActual("@/lib/household/archiveGuard"), lockLiveHouseholds: jest.fn() }));
jest.mock("@/lib/household/treehouseAccount", () => ({ ...jest.requireActual("@/lib/household/treehouseAccount"), isTreehouseHousehold: jest.fn().mockResolvedValue(false) }));
jest.mock("@/lib/membership/selfGrantGuard", () => ({ ...jest.requireActual("@/lib/membership/selfGrantGuard"), findSelfGrantRefusal: jest.fn().mockResolvedValue(null), recordSelfGrantRefusal: jest.fn() }));
jest.mock("@/lib/person/mailAliases", () => ({ removeAliasesForSignInEmail: jest.fn() }));
jest.mock("@/lib/person/mintId", () => ({ mintPersonId: jest.fn().mockResolvedValue(500) }));
jest.mock("@/lib/person/ownHousehold", () => ({ createInOwnHousehold: jest.fn() }));
jest.mock("@/lib/emergencyContacts/service", () => ({ reconcileAndWarn: jest.fn() }));

const reconcile = reconcileAndWarn as jest.Mock;
const tx = { person: { create: jest.fn(), count: jest.fn().mockResolvedValue(1), findMany: jest.fn().mockResolvedValue([]) }, auditLog: { create: jest.fn() } };

const WARNING = {
    code: "EMERGENCY_CONTACT_CONFLICT",
    householdId: 70,
    conflictedContactIds: [9],
    hasValidContact: false,
    message: "Your emergency contact is now a household member, so your household has no valid emergency contact. Please add one.",
};

function post(body: Record<string, unknown>) {
    return POST(new Request("http://localhost/api/membership-ops/people", { method: "POST", body: JSON.stringify(body) }) as unknown as NextRequest);
}

/** Sends a complete new parent with household 99, so only the disagreement can refuse it. */
async function expectParentRefusal(reason: RegExp) {
    const res = await post({ name: "Kid", dob: "2015-01-01", parentEmail: "parent@example.com", parentName: "Parent", parentOver25: true, householdId: 99 });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.fields).toEqual(["parentEmail"]);
    expect(body.error).toMatch(reason);
    expect(body.error).toContain("Clear the parent's email or the household");
    expect(body.error).not.toMatch(/\d/);
    expect(prisma.$transaction).not.toHaveBeenCalled();
}

beforeEach(() => {
    jest.clearAllMocks();
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 3, isBoardMember: true } });
    (prisma.person.findUnique as jest.Mock).mockResolvedValue(null);
    (prisma.$transaction as jest.Mock).mockImplementation((fn: (t: typeof tx) => unknown) => fn(tx));
    tx.person.create.mockResolvedValue({ id: 500, householdId: 70, email: "kid@example.com", name: "Kid" });
});

describe("POST /api/membership-ops/people — joining an existing household", () => {
    it("re-checks the household's emergency contacts in the add's transaction and returns the warning", async () => {
        reconcile.mockResolvedValue(WARNING);

        const res = await post({ name: "Kid", email: "kid@example.com", over25: true, householdId: 70 });

        expect(res.status).toBe(200);
        expect(reconcile).toHaveBeenCalledWith(tx, 70);
        expect(reconcile.mock.invocationCallOrder[0]).toBeGreaterThan(tx.person.create.mock.invocationCallOrder[0]);
        expect((await res.json()).warning).toEqual(WARNING);
    });

    it("returns no warning when no contact matches", async () => {
        reconcile.mockResolvedValue(null);

        const res = await post({ name: "Kid", email: "kid@example.com", over25: true, householdId: 70 });

        expect(res.status).toBe(200);
        expect((await res.json()).warning).toBeNull();
    });

    it("re-checks the parent's household when the add names a parent on file", async () => {
        (prisma.person.findUnique as jest.Mock).mockResolvedValue({ id: 7, householdId: 70 });
        reconcile.mockResolvedValue(null);

        const res = await post({ name: "Kid", dob: "2015-01-01", parentEmail: "parent@example.com" });

        expect(res.status).toBe(200);
        expect(reconcile).toHaveBeenCalledWith(tx, 70);
    });

    it.each([
        ["the household alone", { householdId: 70 }],
        ["the parent's email alone", { parentEmail: "parent@example.com" }],
        ["a parent and the household they are in", { parentEmail: "parent@example.com", householdId: 70 }],
        ["a parent and their household's id as text", { parentEmail: "parent@example.com", householdId: "70" }],
    ])("puts the person in the household given by %s", async (_given, joins) => {
        (prisma.person.findUnique as jest.Mock).mockResolvedValue({ id: 7, householdId: 70 });
        reconcile.mockResolvedValue(null);

        const res = await post({ name: "Kid", dob: "2015-01-01", ...joins });

        expect(res.status).toBe(200);
        expect(tx.person.create).toHaveBeenCalledTimes(1);
        expect(tx.person.create.mock.calls[0][0].data).toMatchObject({ name: "Kid", householdId: 70 });
    });

    it("refuses a parent on file who is in a different household from the one given, and creates nobody", async () => {
        (prisma.person.findUnique as jest.Mock).mockResolvedValue({ id: 7, householdId: 70 });

        await expectParentRefusal(/different household/);
    });

    it("refuses a parent's email no one has when a household is given, and creates nobody", async () => {
        await expectParentRefusal(/No one on file/);
    });

    it("runs no contact re-check when the add is refused", async () => {
        tx.person.count.mockResolvedValueOnce(0);

        const res = await post({ name: "Kid", email: "kid@example.com", over25: true, householdId: 70 });

        expect(res.status).toBe(409);
        expect(reconcile).not.toHaveBeenCalled();
    });
});

describe("POST /api/membership-ops/people — a name already in the household", () => {
    const KID = { name: " kid  ONE ", dob: "2015-01-01" };

    beforeEach(() => {
        tx.person.findMany.mockResolvedValue([{ id: 41, name: "Kid One", email: null }, { id: 42, name: "Kid Oneida", email: null }]);
        reconcile.mockResolvedValue(null);
    });
    afterEach(() => { tx.person.findMany.mockResolvedValue([]); });

    it.each([
        ["the household chosen", { householdId: 70 }],
        ["the household of a parent on file", { parentEmail: "parent@example.com" }],
    ])("asks before adding them to %s, creating nobody", async (_which, joins) => {
        (prisma.person.findUnique as jest.Mock).mockResolvedValue({ id: 7, householdId: 70 });

        for (const extra of [{}, { acknowledgeSameName: "yes" }]) {
            const res = await post({ ...KID, ...joins, ...extra });

            expect(res.status).toBe(409);
            const body = await res.json();
            expect(body.code).toBe(SAME_NAME_CODE);
            expect(body.error).toContain("Kid One (#41)");
            expect(body.error).not.toContain("#42");
        }
        expect(tx.person.findMany.mock.calls[0][0].where).toMatchObject({ householdId: 70 });
        expect(tx.person.create).not.toHaveBeenCalled();
        expect(tx.auditLog.create).not.toHaveBeenCalled();
    });

    it("adds them once the name is acknowledged", async () => {
        expect((await post({ ...KID, householdId: 70, acknowledgeSameName: true })).status).toBe(200);
        expect(tx.person.create).toHaveBeenCalledTimes(1);
    });

    const ownHousehold = { actorId: 3, affectedEntityId: 70, newData: {} };
    it.each<[string, number, () => unknown]>([
        ["the actor's own household", 403, () => jest.mocked(findSelfGrantRefusal).mockResolvedValueOnce(ownHousehold)],
        ["a household the actor joined meanwhile", 403, () => jest.mocked(findSelfGrantRefusal).mockResolvedValueOnce(null).mockResolvedValueOnce(ownHousehold)],
        ["a denied household", 409, () => jest.mocked(lockAndFindDeniedHousehold).mockResolvedValueOnce(70)],
        ["an archived household", 409, () => jest.mocked(lockLiveHouseholds).mockRejectedValueOnce(new ArchivedHouseholdError())],
        ["a Treehouse account's household", 409, () => jest.mocked(isTreehouseHousehold).mockResolvedValueOnce(true)],
    ])("refuses %s without naming anyone", async (_which, status, arrange) => {
        arrange();

        const res = await post({ ...KID, householdId: 70 });

        expect(res.status).toBe(status);
        const body = await res.json();
        expect(body.code).not.toBe(SAME_NAME_CODE);
        expect(body.error).not.toContain("Kid One");
        expect(tx.person.findMany).not.toHaveBeenCalled();
    });
});

describe("POST /api/membership-ops/people — a household of their own", () => {
    it("runs no contact re-check and returns no warning", async () => {
        (createInOwnHousehold as jest.Mock).mockResolvedValue({ id: 501, householdId: 71, email: "solo@example.com", name: "Solo" });

        const res = await post({ name: "Solo", email: "solo@example.com", over25: true });

        expect(res.status).toBe(200);
        expect(reconcile).not.toHaveBeenCalled();
        expect((await res.json()).warning).toBeNull();
    });
});
