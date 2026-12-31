/**
 * @jest-environment node
 *
 * A member edit compares the submitted age with the one stored once it holds the
 * household lock, so a non-lead's save never replaces an age a lead has just corrected.
 */

import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { PATCH } from "@/app/api/household/member/route";
import { AGE_LEAD_ONLY_REFUSAL } from "@/lib/person/adultDob";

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
const yearsAgo = (n: number) => new Date(Date.UTC(new Date().getUTCFullYear() - n, 0, 1));
const FIRST_DOB = yearsAgo(20);
const CORRECTED_DOB = yearsAgo(21);

type Age = { dateOfBirth: Date | null; isDeclaredAdult: boolean };
const dated = (dateOfBirth: Date): Age => ({ dateOfBirth, isDeclaredAdult: false });
const DECLARED: Age = { dateOfBirth: null, isDeclaredAdult: true };

function signInAs(id: number) {
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id } });
    householdLeadship.mockResolvedValue({ householdId: HOUSEHOLD, isLead: id === LEAD });
}

/** The stored age when the request arrives, and once it holds the household lock. */
function storedAge(onArrival: Age, underLock: Age) {
    (prisma.person.findUnique as jest.Mock).mockResolvedValue({
        id: NON_LEAD,
        householdId: HOUSEHOLD,
        email: null,
        ageToCome: null,
        ...onArrival,
        canAccessStaging: false,
        _count: { accounts: 0, roles: 0, programsLed: 0, programVolunteers: 0, bgAttestationsAsSubject: 0, personBgProcesses: 0, toolStatuses: 0 },
        budgetOwnersOwned: [],
        budgetOwnerTreasurerships: [],
        instancesLed: [],
    });
    tx.person.findFirst.mockResolvedValue({ id: NON_LEAD, ...underLock });
}

/** Saves a new name, resending `age` as the form does. */
function saveName(age: Age) {
    return PATCH(new Request("http://localhost/api/household/member", {
        method: "PATCH",
        body: JSON.stringify({
            personId: NON_LEAD,
            name: "New Name",
            dob: age.dateOfBirth?.toISOString().slice(0, 10) ?? "",
            over25: age.isDeclaredAdult,
        }),
    }) as unknown as NextRequest);
}

beforeEach(() => {
    jest.clearAllMocks();
    (prisma.person.findMany as jest.Mock).mockResolvedValue([{ id: LEAD }]);
    tx.person.findMany.mockResolvedValue([{ id: LEAD }]);
    tx.person.update.mockResolvedValue({ id: NON_LEAD });
});

describe("PATCH /api/household/member — the stored age changes before the edit takes the household lock", () => {
    it.each([
        ["a corrected date", dated(FIRST_DOB), dated(CORRECTED_DOB)],
        ["an over-25 declaration in place of the date", dated(FIRST_DOB), DECLARED],
        ["a date in place of the over-25 declaration", DECLARED, dated(CORRECTED_DOB)],
    ])("refuses a non-lead resending the earlier age over %s, writing nothing", async (_label, onArrival, underLock) => {
        signInAs(NON_LEAD);
        storedAge(onArrival, underLock);

        const res = await saveName(onArrival);

        expect(res.status).toBe(403);
        expect((await res.json()).error).toBe(AGE_LEAD_ONLY_REFUSAL);
        expect(tx.person.update).not.toHaveBeenCalled();
        expect(tx.auditLog.create).not.toHaveBeenCalled();
    });

    it("saves a lead's edit", async () => {
        signInAs(LEAD);
        storedAge(dated(FIRST_DOB), dated(CORRECTED_DOB));

        expect((await saveName(dated(FIRST_DOB))).status).toBe(200);
        expect(tx.person.update.mock.calls[0][0].data).toMatchObject({ name: "New Name", dateOfBirth: FIRST_DOB });
    });
});

describe("PATCH /api/household/member — the stored age is unchanged under the household lock", () => {
    it.each([
        ["date", dated(FIRST_DOB)],
        ["over-25 declaration", DECLARED],
    ])("saves a non-lead's new name when the form resends the same %s", async (_label, age) => {
        signInAs(NON_LEAD);
        storedAge(age, age);

        expect((await saveName(age)).status).toBe(200);
        expect(tx.person.update.mock.calls[0][0].data.name).toBe("New Name");
    });
});
