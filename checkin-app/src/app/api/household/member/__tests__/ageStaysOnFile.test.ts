/**
 * @jest-environment node
 *
 * A member edit that sends a blank age is refused when the member has an age stored
 * once the edit holds the household lock.
 */

import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { PATCH } from "@/app/api/household/member/route";
import { AGE_REQUIRED_REFUSAL } from "@/lib/person/adultDob";
import { logBackendError } from "@/lib/logger";

// The archived-household guard has its own tests; here every household is live.
jest.mock("@/lib/household/archiveGuard", () => ({
    ...jest.requireActual("@/lib/household/archiveGuard"),
    lockLiveHouseholds: jest.fn(),
}));

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/logger", () => ({ logger: { error: jest.fn() }, logBackendError: jest.fn() }));
jest.mock("@/lib/emergencyContacts/service", () => ({ reconcileAndWarn: jest.fn().mockResolvedValue(null) }));
jest.mock("@/lib/membership/boardAlerts", () => ({ notifyBoardOfYouthLeads: jest.fn().mockResolvedValue([]) }));
jest.mock("@/lib/household/leads", () => ({
    ...jest.requireActual("@/lib/household/leads"),
    householdLeadship: jest.fn(),
}));

const tx = {
    person: { findFirst: jest.fn(), update: jest.fn(), findMany: jest.fn() },
    auditLog: { create: jest.fn() },
};
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        person: { findUnique: jest.fn(), findMany: jest.fn() },
        $transaction: jest.fn((fn: (t: unknown) => unknown) => fn(tx)),
    },
}));

const { householdLeadship } = jest.requireMock("@/lib/household/leads") as { householdLeadship: jest.Mock };

const LEAD = 1;
const NON_LEAD = 3;
const HOUSEHOLD = 10;
const NO_AGE = { dateOfBirth: null, isDeclaredAdult: false };
const DATED = { dateOfBirth: new Date("2005-01-01"), isDeclaredAdult: false };
const DECLARED = { dateOfBirth: null, isDeclaredAdult: true };

function signInAs(id: number) {
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id } });
    householdLeadship.mockResolvedValue({ householdId: HOUSEHOLD, isLead: id === LEAD });
}

function saveNameWithBlankAge() {
    return PATCH(new Request("http://localhost/api/household/member", {
        method: "PATCH",
        body: JSON.stringify({ personId: NON_LEAD, name: "New Name", dob: "", over25: false }),
    }) as unknown as NextRequest);
}

beforeEach(() => {
    jest.clearAllMocks();
    (prisma.person.findUnique as jest.Mock).mockResolvedValue({
        id: NON_LEAD,
        householdId: HOUSEHOLD,
        email: null,
        ageToCome: null,
        ...NO_AGE,
        canAccessStaging: false,
        _count: { accounts: 0, roles: 0, programsLed: 0, programVolunteers: 0, bgAttestationsAsSubject: 0, personBgProcesses: 0, toolStatuses: 0 },
        budgetOwnersOwned: [],
        budgetOwnerTreasurerships: [],
        instancesLed: [],
    });
    (prisma.person.findMany as jest.Mock).mockResolvedValue([{ id: LEAD }]);
    tx.person.findMany.mockResolvedValue([{ id: LEAD }]);
    tx.person.update.mockResolvedValue({ id: NON_LEAD });
});

describe.each([
    ["a lead", LEAD],
    ["the member, who does not lead", NON_LEAD],
])("PATCH /api/household/member — %s saves a new name with a blank age", (_label, caller) => {
    beforeEach(() => signInAs(caller));

    it.each([
        ["a date of birth", DATED],
        ["an over-25 declaration", DECLARED],
    ])("is refused when %s is stored under the household lock, writing nothing", async (_age, underLock) => {
        tx.person.findFirst.mockResolvedValue({ id: NON_LEAD, ...underLock });

        const res = await saveNameWithBlankAge();

        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe(AGE_REQUIRED_REFUSAL);
        expect(tx.person.update).not.toHaveBeenCalled();
        expect(tx.auditLog.create).not.toHaveBeenCalled();
        expect(logBackendError).not.toHaveBeenCalled();
    });

    it("saves when the member still has no age", async () => {
        tx.person.findFirst.mockResolvedValue({ id: NON_LEAD, ...NO_AGE });

        expect((await saveNameWithBlankAge()).status).toBe(200);
        expect(tx.person.update.mock.calls[0][0].data.name).toBe("New Name");
    });
});
