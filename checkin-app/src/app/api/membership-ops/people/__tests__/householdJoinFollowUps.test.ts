/**
 * @jest-environment node
 *
 * A staff add into an existing household re-checks that household's emergency contacts in the
 * add's transaction and returns the warning; every add clears the attendance cache after commit.
 */

import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { POST } from "@/app/api/membership-ops/people/route";
import { reconcileAndWarn } from "@/lib/emergencyContacts/service";
import { invalidateAttendanceCache } from "@/lib/getFullAttendance";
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
jest.mock("@/lib/membership/householdStatus", () => ({ ...jest.requireActual("@/lib/membership/householdStatus"), lockAndFindDeniedHousehold: jest.fn().mockResolvedValue(null) }));
jest.mock("@/lib/household/archiveGuard", () => ({ ...jest.requireActual("@/lib/household/archiveGuard"), lockLiveHouseholds: jest.fn() }));
jest.mock("@/lib/household/treehouseAccount", () => ({ ...jest.requireActual("@/lib/household/treehouseAccount"), isTreehouseHousehold: jest.fn().mockResolvedValue(false) }));
jest.mock("@/lib/membership/selfGrantGuard", () => ({ ...jest.requireActual("@/lib/membership/selfGrantGuard"), findSelfGrantRefusal: jest.fn().mockResolvedValue(null) }));
jest.mock("@/lib/person/mailAliases", () => ({ removeAliasesForSignInEmail: jest.fn() }));
jest.mock("@/lib/person/mintId", () => ({ mintPersonId: jest.fn().mockResolvedValue(500) }));
jest.mock("@/lib/person/ownHousehold", () => ({ createInOwnHousehold: jest.fn() }));
jest.mock("@/lib/emergencyContacts/service", () => ({ reconcileAndWarn: jest.fn() }));
jest.mock("@/lib/getFullAttendance", () => ({ invalidateAttendanceCache: jest.fn() }));

const reconcile = reconcileAndWarn as jest.Mock;
const tx = { person: { create: jest.fn(), count: jest.fn().mockResolvedValue(1) }, auditLog: { create: jest.fn() } };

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
        expect(invalidateAttendanceCache).toHaveBeenCalledTimes(1);
    });

    it("returns no warning when no contact matches", async () => {
        reconcile.mockResolvedValue(null);

        const res = await post({ name: "Kid", email: "kid@example.com", over25: true, householdId: 70 });

        expect(res.status).toBe(200);
        expect((await res.json()).warning).toBeNull();
        expect(invalidateAttendanceCache).toHaveBeenCalledTimes(1);
    });

    it("re-checks the parent's household when the add names a parent on file", async () => {
        (prisma.person.findUnique as jest.Mock).mockResolvedValue({ id: 7, householdId: 70 });
        reconcile.mockResolvedValue(null);

        const res = await post({ name: "Kid", dob: "2015-01-01", parentEmail: "parent@example.com" });

        expect(res.status).toBe(200);
        expect(reconcile).toHaveBeenCalledWith(tx, 70);
    });

    it("puts the person in the parent's household when the add also names another household", async () => {
        (prisma.person.findUnique as jest.Mock).mockResolvedValue({ id: 7, householdId: 70 });
        reconcile.mockResolvedValue(null);

        const res = await post({ name: "Kid", dob: "2015-01-01", parentEmail: "parent@example.com", householdId: 99 });

        expect(res.status).toBe(200);
        expect(tx.person.create).toHaveBeenCalledTimes(1);
        expect(tx.person.create.mock.calls[0][0].data).toMatchObject({ name: "Kid", householdId: 70 });
    });

    it("clears no cache when the add is refused", async () => {
        tx.person.count.mockResolvedValueOnce(0);

        const res = await post({ name: "Kid", email: "kid@example.com", over25: true, householdId: 70 });

        expect(res.status).toBe(409);
        expect(reconcile).not.toHaveBeenCalled();
        expect(invalidateAttendanceCache).not.toHaveBeenCalled();
    });
});

describe("POST /api/membership-ops/people — a household of their own", () => {
    it("runs no contact re-check, returns no warning and clears the attendance cache", async () => {
        (createInOwnHousehold as jest.Mock).mockResolvedValue({ id: 501, householdId: 71, email: "solo@example.com", name: "Solo" });

        const res = await post({ name: "Solo", email: "solo@example.com", over25: true });

        expect(res.status).toBe(200);
        expect(reconcile).not.toHaveBeenCalled();
        expect((await res.json()).warning).toBeNull();
        expect(invalidateAttendanceCache).toHaveBeenCalledTimes(1);
    });
});
