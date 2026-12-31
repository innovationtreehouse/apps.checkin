/**
 * @jest-environment node
 *
 * A profile save that sends a blank age is refused when the caller has an age stored
 * at the save's second read, with or without a household.
 */

import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { PATCH } from "@/app/api/profile/route";
import { AGE_REQUIRED_REFUSAL } from "@/lib/person/adultDob";
import { logBackendError } from "@/lib/logger";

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

const LEAD = 1;
const ME = 3;
const NO_AGE = { dateOfBirth: null, isDeclaredAdult: false };
const DATED = { dateOfBirth: new Date("2005-01-01"), isDeclaredAdult: false };
const DECLARED = { dateOfBirth: null, isDeclaredAdult: true };

function saveNameWithBlankAge() {
    return PATCH(new Request("http://localhost/api/profile", {
        method: "PATCH",
        body: JSON.stringify({ name: "New Name", dob: null, over25: false }),
    }) as unknown as NextRequest);
}

beforeEach(() => {
    jest.clearAllMocks();
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: ME } });
    tx.person.update.mockResolvedValue({});
});

describe.each([
    { who: "a household lead", householdId: 10, leadId: ME },
    { who: "a member who does not lead", householdId: 10, leadId: LEAD },
    { who: "someone with no household", householdId: null, leadId: LEAD },
])("PATCH /api/profile — $who saves a new name with a blank age", ({ householdId, leadId }) => {
    beforeEach(() => {
        (prisma.person.findUnique as jest.Mock).mockResolvedValue({ ...NO_AGE, ageToCome: null, householdId });
        (prisma.person.findMany as jest.Mock).mockResolvedValue([{ id: leadId }]);
        tx.person.findMany.mockResolvedValue([{ id: leadId }]);
    });

    it.each([
        ["a date of birth", DATED],
        ["an over-25 declaration", DECLARED],
    ])("is refused when %s is stored at the second read, writing nothing", async (_age, stored) => {
        tx.person.findUnique.mockResolvedValue({ ...stored, householdId });

        const res = await saveNameWithBlankAge();

        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe(AGE_REQUIRED_REFUSAL);
        expect(tx.person.update).not.toHaveBeenCalled();
        expect(tx.auditLog.create).not.toHaveBeenCalled();
        expect(logBackendError).not.toHaveBeenCalled();
    });

    it("saves when they still have no age", async () => {
        tx.person.findUnique.mockResolvedValue({ ...NO_AGE, householdId });

        expect((await saveNameWithBlankAge()).status).toBe(200);
        expect(tx.person.update.mock.calls[0][0].data.name).toBe("New Name");
    });
});
