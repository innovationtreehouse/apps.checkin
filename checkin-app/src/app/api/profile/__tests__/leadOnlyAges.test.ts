/**
 * @jest-environment node
 *
 * On the profile, a non-lead in a household with a lead cannot change their own
 * date of birth or over-25 declaration. A lead, a household with no lead, and
 * someone with no household are unchanged. The save checks again once it holds the
 * household lock.
 */

import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { PATCH } from "@/app/api/profile/route";
import { AGE_LEAD_ONLY_REFUSAL, AGE_REQUIRED_REFUSAL } from "@/lib/person/adultDob";
import { notifyBoardOfYouthLeads } from "@/lib/membership/boardAlerts";
import { deliverOutbox } from "@/lib/emailOutbox";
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

const mockSession = getServerSession as jest.Mock;
const findMe = prisma.person.findUnique as jest.Mock;
const findLeads = prisma.person.findMany as jest.Mock;
const update = tx.person.update;

const ME = 3;
const LEAD = 1;

function patch(body: Record<string, unknown>) {
    return PATCH(new Request("http://localhost/api/profile", { method: "PATCH", body: JSON.stringify(body) }) as unknown as NextRequest);
}

beforeEach(() => {
    jest.clearAllMocks();
    mockSession.mockResolvedValue({ user: { id: ME } });
    findMe.mockResolvedValue({ dateOfBirth: null, isDeclaredAdult: false, householdId: 10 });
    findLeads.mockResolvedValue([{ id: LEAD }]);
    // The reads under the lock see what the early reads saw, unless a test says otherwise.
    tx.person.findUnique.mockImplementation((args) => findMe(args));
    tx.person.findMany.mockImplementation((args) => findLeads(args));
    update.mockResolvedValue({});
});

describe("PATCH /api/profile — own age", () => {
    it.each([
        ["a date of birth", { dob: "1990-01-01", over25: false }],
        ["an over-25 declaration", { dob: null, over25: true }],
    ])("refuses a non-lead setting %s in a household with a lead, writing nothing", async (_label, fields) => {
        const res = await patch({ name: "Me", ...fields });
        expect(res.status).toBe(403);
        expect((await res.json()).error).toBe(AGE_LEAD_ONLY_REFUSAL);
        expect(update).not.toHaveBeenCalled();
    });

    it("lets a non-lead save other fields while their age is resent unchanged", async () => {
        findMe.mockResolvedValue({ dateOfBirth: null, isDeclaredAdult: true, householdId: 10 });
        expect((await patch({ name: "Me", dob: null, over25: true })).status).toBe(200);
        expect(update).toHaveBeenCalled();
    });

    it("lets a non-lead save when the age fields are left out", async () => {
        expect((await patch({ name: "Me" })).status).toBe(200);
    });

    it.each(["ADULT", "CHILD"])("writes no %s a lead sends in place of an age", async (ageToCome) => {
        findLeads.mockResolvedValue([{ id: ME }]);
        await patch({ name: "Me", ageToCome });
        for (const [{ data }] of update.mock.calls) expect(data).not.toHaveProperty("ageToCome");
    });

    it("lets a lead set their own date of birth", async () => {
        findLeads.mockResolvedValue([{ id: ME }]);
        expect((await patch({ dob: "1990-01-01", over25: false })).status).toBe(200);
    });

    it("lets a member of a household with no lead set their own date of birth", async () => {
        findLeads.mockResolvedValue([]);
        expect((await patch({ dob: "1990-01-01", over25: false })).status).toBe(200);
    });

    it("leaves someone with no household unchanged", async () => {
        findMe.mockResolvedValue({ dateOfBirth: null, isDeclaredAdult: false, householdId: null });
        expect((await patch({ dob: "1990-01-01", over25: false })).status).toBe(200);
        expect(findLeads).not.toHaveBeenCalled();
    });
});

describe("PATCH /api/profile — something changes before the save takes the household lock", () => {
    async function expectAgeRefused(res: Response) {
        expect(res.status).toBe(403);
        expect((await res.json()).error).toBe(AGE_LEAD_ONLY_REFUSAL);
        expect(update).not.toHaveBeenCalled();
        expect(tx.auditLog.create).not.toHaveBeenCalled();
        expect(logBackendError).not.toHaveBeenCalled();
    }

    describe("the caller stops leading", () => {
        beforeEach(() => {
            findLeads.mockResolvedValue([{ id: ME }]);
            tx.person.findMany.mockResolvedValue([{ id: LEAD }]);
        });

        it("refuses their own new age, writing nothing", async () => {
            await expectAgeRefused(await patch({ name: "Me", dob: "1990-01-01", over25: false }));
        });

        it("still saves their own name", async () => {
            expect((await patch({ name: "New Name" })).status).toBe(200);
            expect(update.mock.calls[0][0].data.name).toBe("New Name");
        });
    });

    it("refuses a non-lead's resent age once the stored age has changed, writing nothing", async () => {
        findMe.mockResolvedValue({ dateOfBirth: null, isDeclaredAdult: true, householdId: 10 });
        tx.person.findUnique.mockResolvedValue({ dateOfBirth: new Date("2005-01-01"), isDeclaredAdult: false, householdId: 10 });
        await expectAgeRefused(await patch({ name: "Me", dob: null, over25: true }));
    });

    it("refuses an age from a caller who has moved to a household they do not lead, writing nothing", async () => {
        findLeads.mockResolvedValue([{ id: ME }]);
        tx.person.findUnique.mockResolvedValue({ dateOfBirth: null, isDeclaredAdult: false, householdId: 11 });
        tx.person.findMany.mockImplementation(({ where }) => Promise.resolve(where.householdId === 11 ? [{ id: LEAD }] : []));
        await expectAgeRefused(await patch({ dob: "1990-01-01", over25: false }));
    });
});

describe("PATCH /api/profile — emergency contacts", () => {
    it("re-checks the household's contacts after storing the new phone", async () => {
        expect((await patch({ phone: "555-555-2000" })).status).toBe(200);
        expect(reconcileHouseholdConflicts).toHaveBeenCalledWith(tx, 10);
        expect(update.mock.invocationCallOrder[0]).toBeLessThan(jest.mocked(reconcileHouseholdConflicts).mock.invocationCallOrder[0]);
    });
});

describe("PATCH /api/profile — an age must stay on file", () => {
    beforeEach(() => findLeads.mockResolvedValue([{ id: ME }]));

    it("refuses clearing an over-25 declaration on file, writing nothing", async () => {
        findMe.mockResolvedValue({ dateOfBirth: null, isDeclaredAdult: true, householdId: 10 });
        const res = await patch({ dob: "", over25: false });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe(AGE_REQUIRED_REFUSAL);
        expect(update).not.toHaveBeenCalled();
    });

    it("lets someone with no age on file save with the age still blank", async () => {
        expect((await patch({ name: "Me", dob: null, over25: false })).status).toBe(200);
    });

    it("lets someone with no age on file declare over 25", async () => {
        expect((await patch({ dob: null, over25: true })).status).toBe(200);
        expect(update.mock.calls[0][0].data.isDeclaredAdult).toBe(true);
    });
});

describe("PATCH /api/profile — the under-18 lead email", () => {
    beforeEach(() => findLeads.mockResolvedValue([{ id: ME }]));

    it("is written in the save's transaction and sent after it commits", async () => {
        jest.mocked(notifyBoardOfYouthLeads).mockResolvedValueOnce([93]);
        expect((await patch({ dob: "2015-01-01", over25: false })).status).toBe(200);
        expect(notifyBoardOfYouthLeads).toHaveBeenCalledWith(tx, [{ id: ME, dateOfBirth: null }]);
        expect(deliverOutbox).toHaveBeenCalledWith([93]);
    });

    it("is never sent when the save rolls back", async () => {
        jest.mocked(notifyBoardOfYouthLeads).mockResolvedValueOnce([94]);
        (prisma.$transaction as jest.Mock).mockImplementationOnce(async (fn: (t: unknown) => unknown) => {
            await fn(tx);
            throw new Error("commit failed");
        });
        expect((await patch({ dob: "2015-01-01", over25: false })).status).toBe(500);
        expect(notifyBoardOfYouthLeads).toHaveBeenCalledWith(tx, expect.anything());
        expect(deliverOutbox).not.toHaveBeenCalled();
    });
});

describe("PATCH /api/profile — an unreadable date of birth", () => {
    it("answers 400, writing nothing", async () => {
        expect((await patch({ dob: "not-a-date", over25: false })).status).toBe(400);
        expect(update).not.toHaveBeenCalled();
    });
});
