/**
 * @jest-environment node
 *
 * Making or removing a household lead checks again, once it holds the household lock,
 * that the caller may make the change and that the person is still in the household.
 */

import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { logBackendError } from "@/lib/logger";
import { lockLiveHouseholds } from "@/lib/household/archiveGuard";
import { DELETE, POST } from "@/app/api/household/lead/route";

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/logger", () => ({ logger: { error: jest.fn() }, logBackendError: jest.fn() }));
jest.mock("@/lib/appSettings", () => ({ ...jest.requireActual("@/lib/appSettings"), orgToday: jest.fn().mockResolvedValue(new Date("2026-12-12")) }));
jest.mock("@/lib/membership/settleHouseholdBg", () => ({ settleAfterEvent: jest.fn().mockResolvedValue([]) }));
jest.mock("@/lib/membership/householdStatus", () => ({
    ...jest.requireActual("@/lib/membership/householdStatus"),
    lockAndFindDeniedHousehold: jest.fn().mockResolvedValue(null),
}));
jest.mock("@/lib/household/archiveGuard", () => ({
    ...jest.requireActual("@/lib/household/archiveGuard"),
    lockLiveHouseholds: jest.fn(),
}));

const tx = {
    person: { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn(), count: jest.fn(), update: jest.fn() },
    orgMembershipProcess: { findMany: jest.fn().mockResolvedValue([]) },
    auditLog: { create: jest.fn() },
};
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        person: { findUnique: jest.fn() },
        auditLog: { create: jest.fn() },
        $transaction: jest.fn((fn: (t: unknown) => unknown) => fn(tx)),
    },
}));

const ME = 1;
const OTHER = 3;
const HOUSEHOLD = 10;
const ELSEWHERE = 20;

const PROMOTION_REFUSAL = "Only household leads, board members, or sysadmins can promote household members";
const REMOVAL_REFUSAL = "Only household leads, board members, or sysadmins can remove leads";
const OWN_HOUSEHOLD_REMOVAL_REFUSAL = "Only a lead of your own household can remove one of its leads; your Board or sysadmin role applies to other households.";

type Caller = { isSysadmin: boolean; isBoardMember: boolean; isHouseholdLead: boolean; householdId: number };
const LEAD: Caller = { isSysadmin: false, isBoardMember: false, isHouseholdLead: true, householdId: HOUSEHOLD };
const BOARD_ELSEWHERE: Caller = { isSysadmin: false, isBoardMember: true, isHouseholdLead: false, householdId: ELSEWHERE };
const NO_ROLE_ELSEWHERE: Caller = { ...BOARD_ELSEWHERE, isBoardMember: false };
const SYSADMIN_ELSEWHERE: Caller = { ...NO_ROLE_ELSEWHERE, isSysadmin: true };
const BOTH_ROLES_ELSEWHERE: Caller = { ...BOARD_ELSEWHERE, isSysadmin: true };

const LEADING = { id: OTHER, householdId: HOUSEHOLD, isHouseholdLead: true };
const ADULT_NOT_LEADING = { ...LEADING, isHouseholdLead: false, isDeclaredAdult: true };

/** The caller, and the person being changed, as stored when the request arrives and once the household lock is held. */
function callerIs(onArrival: Caller, underLock: Caller, target: typeof LEADING = LEADING, targetUnderLock = target) {
    let stored = onArrival;
    let storedTarget = target;
    jest.mocked(lockLiveHouseholds).mockImplementation(async () => { stored = underLock; storedTarget = targetUnderLock; });
    const findUnique = async ({ where }: { where: { id: number } }) => where.id === ME
        ? { id: ME, ...stored }
        : storedTarget;
    (prisma.person.findUnique as jest.Mock).mockImplementation(findUnique);
    tx.person.findUnique.mockImplementation(findUnique);
    tx.person.findFirst.mockImplementation(async ({ where }: { where: { id: number; householdId: number; isHouseholdLead: boolean } }) =>
        where.id === ME && where.householdId === stored.householdId && where.isHouseholdLead === stored.isHouseholdLead ? { id: ME } : null);
}

const call = (handler: typeof POST, personId = OTHER) => handler(new Request("http://localhost/api/household/lead", {
    method: "POST",
    body: JSON.stringify({ personId }),
}) as unknown as NextRequest);

async function expectRefused(res: Response, message: string) {
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe(message);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.person.update).not.toHaveBeenCalled();
    expect(tx.auditLog.create).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
}

beforeEach(() => {
    jest.clearAllMocks();
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: ME } });
    tx.person.count.mockResolvedValue(2);
    tx.person.findMany.mockResolvedValue([
        { id: ME, email: "me@example.com" },
        { id: OTHER, email: "other@example.com" },
    ]);
});

describe.each([
    ["POST", POST, PROMOTION_REFUSAL],
    ["DELETE", DELETE, REMOVAL_REFUSAL],
])("%s /api/household/lead — a lead of the household", (_verb, handler, refusal) => {
    it.each([
        ["stops leading", { ...LEAD, isHouseholdLead: false }],
        ["leads another household", { ...LEAD, householdId: ELSEWHERE }],
    ])("is refused when the caller %s before the lock is held", async (_label, underLock) => {
        callerIs(LEAD, underLock);
        await expectRefused(await call(handler), refusal);
    });

    it("goes ahead while the caller still leads", async () => {
        callerIs(LEAD, LEAD);
        expect((await call(handler)).status).toBe(200);
    });
});

describe.each([
    ["POST", POST, ADULT_NOT_LEADING],
    ["DELETE", DELETE, LEADING],
])("%s /api/household/lead — a person who leaves the household before the lock is held", (_verb, handler, target) => {
    it.each([
        ["a lead", LEAD],
        ["a Board member", BOARD_ELSEWHERE],
    ])("tells %s the person was not found", async (_who, caller) => {
        callerIs(caller, caller, target, { ...target, householdId: 30 });
        const res = await call(handler);
        expect(res.status).toBe(404);
        expect((await res.json()).error).toBe("Participant not found");
        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        expect(tx.person.update).not.toHaveBeenCalled();
        expect(tx.auditLog.create).not.toHaveBeenCalled();
        expect(prisma.auditLog.create).not.toHaveBeenCalled();
        expect(logBackendError).not.toHaveBeenCalled();
    });
});

describe("POST /api/household/lead — a Board member or sysadmin from another household", () => {
    beforeEach(() => { tx.person.count.mockResolvedValue(1); });

    it.each([
        ["a Board member", BOARD_ELSEWHERE],
        ["a sysadmin", SYSADMIN_ELSEWHERE],
        ["a sysadmin on the Board", BOTH_ROLES_ELSEWHERE],
    ])("refuses %s who holds neither role once the lock is held", async (_who, onArrival) => {
        callerIs(onArrival, NO_ROLE_ELSEWHERE, ADULT_NOT_LEADING);
        await expectRefused(await call(POST), PROMOTION_REFUSAL);
    });

    it.each([
        ["only the Board role", BOARD_ELSEWHERE],
        ["only the sysadmin role", SYSADMIN_ELSEWHERE],
    ])("promotes when the caller still holds %s", async (_role, underLock) => {
        callerIs(BOTH_ROLES_ELSEWHERE, underLock, ADULT_NOT_LEADING);
        expect((await call(POST)).status).toBe(200);
        expect(tx.person.update).toHaveBeenCalledWith({ where: { id: OTHER }, data: { isHouseholdLead: true } });
        expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
    });
});

describe("DELETE /api/household/lead", () => {
    it("lets a lead remove themselves while another lead remains", async () => {
        callerIs(LEAD, LEAD);
        expect((await call(DELETE, ME)).status).toBe(200);
        expect(tx.person.update).toHaveBeenCalledWith({ where: { id: ME }, data: { isHouseholdLead: false } });
    });

    it("lets a Board member remove a lead in another household", async () => {
        callerIs(BOARD_ELSEWHERE, BOARD_ELSEWHERE);
        expect((await call(DELETE)).status).toBe(200);
        expect(tx.person.update).toHaveBeenCalledWith({ where: { id: OTHER }, data: { isHouseholdLead: false } });
        expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
    });

    it("refuses a Board member who joins the household before the lock is held", async () => {
        callerIs(BOARD_ELSEWHERE, { ...BOARD_ELSEWHERE, householdId: HOUSEHOLD });
        await expectRefused(await call(DELETE), OWN_HOUSEHOLD_REMOVAL_REFUSAL);
    });
});
