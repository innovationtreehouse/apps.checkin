/**
 * @jest-environment node
 *
 * In their own household a sysadmin or board member is an ordinary member: one
 * who is not its lead may neither make nor remove a lead there. On another
 * household the sysadmin and Board path still applies.
 */

import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { addHouseholdLead, removeHouseholdLead } from "@/lib/household/leads";
import { DELETE, POST } from "@/app/api/household/lead/route";
import { findSelfGrantRefusal } from "@/lib/membership/selfGrantGuard";

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/logger", () => ({ logger: { error: jest.fn() }, logBackendError: jest.fn() }));
jest.mock("@/lib/auditActor", () => ({ ...jest.requireActual("@/lib/auditActor"), recordAudit: jest.fn() }));
jest.mock("@/lib/membership/settleHouseholdBg", () => ({ settleAfterEvent: jest.fn().mockResolvedValue([]) }));
jest.mock("@/lib/membership/selfGrantGuard", () => ({
    findSelfGrantRefusal: jest.fn(),
    recordSelfGrantRefusal: jest.fn(),
}));
jest.mock("@/lib/household/leads", () => ({
    ...jest.requireActual("@/lib/household/leads"),
    addHouseholdLead: jest.fn().mockResolvedValue({ created: true }),
    removeHouseholdLead: jest.fn().mockResolvedValue({ removed: true }),
}));
jest.mock("@/lib/household/archiveGuard", () => ({
    ...jest.requireActual("@/lib/household/archiveGuard"),
    lockLiveHouseholds: jest.fn(),
}));
jest.mock("@/lib/prisma", () => {
    const person = { findUnique: jest.fn() };
    return {
        __esModule: true,
        default: {
            person,
            // The transaction reads the same people. Inherited, so the client still equals `{}` below.
            $transaction: jest.fn((fn: (t: unknown) => unknown) => fn(Object.create({ person }))),
        },
    };
});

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

beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(findSelfGrantRefusal).mockImplementation(async (_db, actorId, subject) =>
        "householdId" in subject && subject.householdId === MY_HOUSEHOLD ? { actorId, affectedEntityId: OTHER, newData: {} } : null);
});

describe.each([
    ["POST", POST, addHouseholdLead],
    ["DELETE", DELETE, removeHouseholdLead],
])("%s /api/household/lead", (_verb, handler, write) => {
    it.each([
        ["a sysadmin", { isSysadmin: true }],
        ["a board member", { isBoardMember: true }],
    ])("refuses %s who is not a lead of their own household", async (_who, caller) => {
        setUp(caller, MY_HOUSEHOLD);
        const res = await call(handler);
        expect(res.status).toBe(403);
        expect((await res.json()).error).toMatch(/own household/);
        expect(write).not.toHaveBeenCalled();
    });

    it.each([
        ["a sysadmin", { isSysadmin: true }],
        ["a board member", { isBoardMember: true }],
    ])("lets %s act on another household", async (_who, caller) => {
        setUp(caller, OTHER_HOUSEHOLD);
        expect((await call(handler)).status).toBe(200);
        expect(write).toHaveBeenCalledWith({}, OTHER_HOUSEHOLD, OTHER, ...(handler === POST ? [expect.any(Function)] : []));
    });
});
