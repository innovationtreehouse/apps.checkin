/**
 * @jest-environment node
 *
 * In their own household a sysadmin is an ordinary member: one who is not its
 * lead may neither make nor remove a lead there. On another household the
 * sysadmin path still applies, as does the Board's on any household.
 */

import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { addHouseholdLead, removeHouseholdLead } from "@/lib/household/leads";
import { DELETE, POST } from "@/app/api/household/lead/route";

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/logger", () => ({ logger: { error: jest.fn() }, logBackendError: jest.fn() }));
jest.mock("@/lib/auditActor", () => ({ ...jest.requireActual("@/lib/auditActor"), recordAudit: jest.fn() }));
jest.mock("@/lib/membership/settleHouseholdBg", () => ({ settleAfterEvent: jest.fn().mockResolvedValue([]) }));
jest.mock("@/lib/membership/selfGrantGuard", () => ({
    findSelfGrantRefusal: jest.fn().mockResolvedValue(null),
    recordSelfGrantRefusal: jest.fn(),
}));
jest.mock("@/lib/household/leads", () => ({
    ...jest.requireActual("@/lib/household/leads"),
    addHouseholdLead: jest.fn().mockResolvedValue({ created: true }),
    removeHouseholdLead: jest.fn().mockResolvedValue({ removed: true }),
}));
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        person: { findUnique: jest.fn() },
        $transaction: jest.fn((fn: (t: unknown) => unknown) => fn({})),
    },
}));

const ME = 1;
const OTHER = 3;
const MY_HOUSEHOLD = 10;
const OTHER_HOUSEHOLD = 20;

function setUp(caller: { isSysadmin?: boolean; isBoardMember?: boolean }, targetHouseholdId: number) {
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: ME } });
    (prisma.person.findUnique as jest.Mock).mockImplementation(({ where }) => Promise.resolve(where.id === ME
        ? { isSysadmin: false, isBoardMember: false, ...caller, isHouseholdLead: false, householdId: MY_HOUSEHOLD }
        : { id: OTHER, householdId: targetHouseholdId, isHouseholdLead: true }));
}

const call = (handler: typeof POST) => handler(new Request("http://localhost/api/household/lead", {
    method: "POST",
    body: JSON.stringify({ personId: OTHER }),
}) as unknown as NextRequest);

beforeEach(() => jest.clearAllMocks());

describe.each([
    ["POST", POST, addHouseholdLead],
    ["DELETE", DELETE, removeHouseholdLead],
])("%s /api/household/lead", (_verb, handler, write) => {
    it("refuses a sysadmin who is not a lead of their own household", async () => {
        setUp({ isSysadmin: true }, MY_HOUSEHOLD);
        expect((await call(handler)).status).toBe(403);
        expect(write).not.toHaveBeenCalled();
    });

    it("lets a sysadmin act on another household", async () => {
        setUp({ isSysadmin: true }, OTHER_HOUSEHOLD);
        expect((await call(handler)).status).toBe(200);
        expect(write).toHaveBeenCalledWith({}, OTHER_HOUSEHOLD, OTHER, ...(handler === POST ? [expect.any(Function)] : []));
    });

    it("leaves the Board's path on the caller's own household as it is", async () => {
        setUp({ isBoardMember: true }, MY_HOUSEHOLD);
        expect((await call(handler)).status).not.toBe(403);
    });
});
