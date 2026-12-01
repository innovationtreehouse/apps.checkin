/**
 * @jest-environment node
 *
 * Only a lead of the household edits its address; a sysadmin who is a member
 * but not a lead is refused like any other member.
 */

import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { PATCH } from "@/app/api/household/settings/route";

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/logger", () => ({ logger: { error: jest.fn() }, logBackendError: jest.fn() }));
jest.mock("@/lib/household/archiveGuard", () => ({ ...jest.requireActual("@/lib/household/archiveGuard"), lockLiveHouseholds: jest.fn() }));
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        person: { findUnique: jest.fn() },
        household: { update: jest.fn() },
        auditLog: { create: jest.fn() },
        $transaction: jest.fn(),
    },
}));

const ADDRESS = { line1: "1 Main St", city: "Austin", state: "TX", postalCode: "78701" };

function signInAs(caller: { isHouseholdLead: boolean; isSysadmin: boolean }) {
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 1, isSysadmin: caller.isSysadmin } });
    (prisma.person.findUnique as jest.Mock).mockResolvedValue({ householdId: 10, ...caller });
    (prisma.household.update as jest.Mock).mockResolvedValue({ id: 10, ...ADDRESS, line2: null });
    (prisma.$transaction as jest.Mock).mockImplementation((fn: (tx: unknown) => unknown) => fn(prisma));
}

const save = () => PATCH(new Request("http://localhost/api/household/settings", {
    method: "PATCH",
    body: JSON.stringify(ADDRESS),
}) as unknown as NextRequest);

beforeEach(() => jest.clearAllMocks());

describe("PATCH /api/household/settings", () => {
    it("lets a lead edit the address", async () => {
        signInAs({ isHouseholdLead: true, isSysadmin: false });
        expect((await save()).status).toBe(200);
        expect(prisma.household.update).toHaveBeenCalledWith({ where: { id: 10 }, data: expect.objectContaining(ADDRESS) });
    });

    it.each([
        ["a member", false],
        ["a sysadmin", true],
    ])("refuses %s who is not a lead", async (_who, isSysadmin) => {
        signInAs({ isHouseholdLead: false, isSysadmin });
        expect((await save()).status).toBe(403);
        expect(prisma.household.update).not.toHaveBeenCalled();
    });
});
