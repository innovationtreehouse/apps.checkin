/**
 * @jest-environment node
 *
 * A profile save judges whether the caller is a youth by the age stored once it holds
 * the household lock, and gives the under-18 lead email that same date to compare with.
 * It locks the household the caller is in by then, and rechecks that one's emergency contacts.
 */

import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { PATCH } from "@/app/api/profile/route";
import { notifyBoardOfYouthLeads } from "@/lib/membership/boardAlerts";
import { logBackendError } from "@/lib/logger";
import { reconcileHouseholdConflicts } from "@/lib/emergencyContacts/service";

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/logger", () => ({ logger: { error: jest.fn() }, logBackendError: jest.fn() }));
jest.mock("@/lib/membership/boardAlerts", () => ({ notifyBoardOfYouthLeads: jest.fn().mockResolvedValue([]) }));
jest.mock("@/lib/emailOutbox", () => ({ deliverOutbox: jest.fn() }));
jest.mock("@/lib/emergencyContacts/service", () => ({ reconcileHouseholdConflicts: jest.fn() }));
const tx = {
    $queryRaw: jest.fn(),
    person: { findUnique: jest.fn(), findMany: jest.fn(), update: jest.fn() },
    auditLog: { create: jest.fn() },
};
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        person: { findUnique: jest.fn(), findMany: jest.fn() },
        $transaction: jest.fn((fn: (t: unknown) => unknown) => fn(tx)),
    },
}));

const ME = 3;
const HOUSEHOLD = 10;
const yearsAgo = (n: number) => new Date(Date.UTC(new Date().getUTCFullYear() - n, 0, 1));

type Age = { dateOfBirth: Date | null; isDeclaredAdult: boolean; ageToCome: "ADULT" | "CHILD" | null };
const NO_AGE: Age = { dateOfBirth: null, isDeclaredAdult: false, ageToCome: null };
const UNDER_18: Age = { ...NO_AGE, dateOfBirth: yearsAgo(14) };
const ADULT_DATED: Age = { ...NO_AGE, dateOfBirth: yearsAgo(21) };
const CHILD_TO_COME: Age = { ...NO_AGE, ageToCome: "CHILD" };

/** The caller's stored age once the save holds the household lock; on arrival they have none. */
function ageUnderLock(age: Age) {
    tx.person.findUnique.mockResolvedValue({ ...age, householdId: HOUSEHOLD });
}

function save(body: Record<string, unknown>) {
    return PATCH(new Request("http://localhost/api/profile", { method: "PATCH", body: JSON.stringify(body) }) as unknown as NextRequest);
}

beforeEach(() => {
    jest.clearAllMocks();
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: ME } });
    (prisma.person.findUnique as jest.Mock).mockResolvedValue({ ...NO_AGE, householdId: HOUSEHOLD });
    (prisma.person.findMany as jest.Mock).mockResolvedValue([{ id: ME }]);
    tx.person.findMany.mockResolvedValue([{ id: ME }]);
    tx.person.update.mockResolvedValue({});
});

describe.each([
    ["an under-18 date is stored", UNDER_18],
    ["the caller is recorded as a child whose age is owed", CHILD_TO_COME],
])("PATCH /api/profile — %s under the household lock", (_label, age) => {
    const settings = { notifyNewPrograms: false };
    beforeEach(() => ageUnderLock(age));

    it.each([
        ["a name", { name: "New Name" }],
        ["an over-25 declaration", { dob: null, over25: true }],
        ["a name with a notification choice", { name: "New Name", notificationSettings: settings }],
    ])("refuses %s, writing nothing", async (_field, body) => {
        const res = await save(body);

        expect(res.status).toBe(403);
        expect((await res.json()).error).toBe("Youth profiles are read-only.");
        expect(tx.person.update).not.toHaveBeenCalled();
        expect(tx.auditLog.create).not.toHaveBeenCalled();
        expect(notifyBoardOfYouthLeads).not.toHaveBeenCalled();
        expect(logBackendError).not.toHaveBeenCalled();
    });

    it("saves a change of only notification settings", async () => {
        expect((await save({ notificationSettings: settings })).status).toBe(200);
        expect(tx.person.update.mock.calls[0][0].data.notificationSettings).toEqual(settings);
    });
});

describe("PATCH /api/profile — the caller is no youth under the household lock", () => {
    it("saves a name when they still have no age", async () => {
        ageUnderLock(NO_AGE);
        expect((await save({ name: "New Name" })).status).toBe(200);
        expect(tx.person.update.mock.calls[0][0].data.name).toBe("New Name");
    });

    it("gives the under-18 lead email the date stored under the household lock", async () => {
        ageUnderLock(ADULT_DATED);
        expect((await save({ dob: yearsAgo(15).toISOString().slice(0, 10), over25: false })).status).toBe(200);
        expect(notifyBoardOfYouthLeads).toHaveBeenCalledWith(tx, [{ id: ME, dateOfBirth: ADULT_DATED.dateOfBirth }]);
    });
});

describe("PATCH /api/profile — the household it locks and rechecks emergency contacts in", () => {
    it.each([
        ["the caller's own when they stay put", HOUSEHOLD, [HOUSEHOLD]],
        ["the new one when they moved while the save waited", HOUSEHOLD + 1, [HOUSEHOLD, HOUSEHOLD + 1]],
    ])("is %s", async (_label, householdId, locked) => {
        tx.person.findUnique.mockResolvedValue({ ...NO_AGE, householdId });

        expect((await save({ name: "New Name" })).status).toBe(200);
        expect(tx.$queryRaw.mock.calls.map(([, id]) => id)).toEqual(locked);
        expect(prisma.$transaction).toHaveBeenCalledTimes(locked.length);
        expect(tx.person.update).toHaveBeenCalledTimes(1);
        expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
        expect(jest.mocked(reconcileHouseholdConflicts).mock.calls).toEqual([[tx, householdId]]);
        expect(tx.person.update.mock.invocationCallOrder[0]).toBeLessThan(jest.mocked(reconcileHouseholdConflicts).mock.invocationCallOrder[0]);
    });
});
