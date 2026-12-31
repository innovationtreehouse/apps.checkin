/**
 * @jest-environment node
 *
 * A member edit applies every age rule to the age stored once it holds the household
 * lock: the over-25 declaration, the read-only youth record, the age it writes, and the
 * date the under-18 lead email compares with.
 */

import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { PATCH } from "@/app/api/household/member/route";
import { notifyBoardOfYouthLeads } from "@/lib/membership/boardAlerts";
import { CHILD_DECLARATION_REFUSAL, UNDER_18_DECLARATION_REFUSAL } from "@/lib/person/adultDob";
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
const MEMBER = 3;
const HOUSEHOLD = 10;
const yearsAgo = (n: number) => new Date(Date.UTC(new Date().getUTCFullYear() - n, 0, 1));

type Age = { dateOfBirth: Date | null; isDeclaredAdult: boolean; ageToCome: "ADULT" | "CHILD" | null };
const NO_AGE: Age = { dateOfBirth: null, isDeclaredAdult: false, ageToCome: null };
const UNDER_18: Age = { ...NO_AGE, dateOfBirth: yearsAgo(14) };
const ADULT_DATED: Age = { ...NO_AGE, dateOfBirth: yearsAgo(21) };
const CHILD_TO_COME: Age = { ...NO_AGE, ageToCome: "CHILD" };

/** The stored age when the request arrives, and once it holds the household lock. */
function storedAge(id: number, onArrival: Age, underLock: Age) {
    (prisma.person.findUnique as jest.Mock).mockResolvedValue({
        id,
        householdId: HOUSEHOLD,
        email: null,
        ...onArrival,
        canAccessStaging: false,
        _count: { accounts: 0, roles: 0, programsLed: 0, programVolunteers: 0, bgAttestationsAsSubject: 0, personBgProcesses: 0, toolStatuses: 0 },
        budgetOwnersOwned: [],
        budgetOwnerTreasurerships: [],
        instancesLed: [],
    });
    tx.person.findFirst.mockResolvedValue({ id, ...underLock });
}

function save(personId: number, fields: Record<string, unknown>) {
    return PATCH(new Request("http://localhost/api/household/member", {
        method: "PATCH",
        body: JSON.stringify({ personId, ...fields }),
    }) as unknown as NextRequest);
}

async function expectRefused(res: Response, status: number, message: string) {
    expect(res.status).toBe(status);
    expect((await res.json()).error).toBe(message);
    expect(tx.person.update).not.toHaveBeenCalled();
    expect(tx.auditLog.create).not.toHaveBeenCalled();
    expect(notifyBoardOfYouthLeads).not.toHaveBeenCalled();
    expect(logBackendError).not.toHaveBeenCalled();
}

beforeEach(() => {
    jest.clearAllMocks();
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: LEAD } });
    householdLeadship.mockResolvedValue({ householdId: HOUSEHOLD, isLead: true });
    (prisma.person.findMany as jest.Mock).mockResolvedValue([{ id: LEAD }]);
    tx.person.findMany.mockResolvedValue([{ id: LEAD }]);
    tx.person.update.mockResolvedValue({ id: MEMBER });
});

describe("PATCH /api/household/member — a lead declares a member over 25", () => {
    const DECLARE = { dob: "", over25: true };

    it.each([
        ["an under-18 date is stored", UNDER_18, UNDER_18_DECLARATION_REFUSAL],
        ["the member is recorded as a child whose age is owed", CHILD_TO_COME, CHILD_DECLARATION_REFUSAL],
    ])("is refused when %s under the household lock, writing nothing", async (_label, underLock, message) => {
        storedAge(MEMBER, NO_AGE, underLock);
        await expectRefused(await save(MEMBER, DECLARE), 400, message);
    });

    it("saves when the member still has no age", async () => {
        storedAge(MEMBER, NO_AGE, NO_AGE);
        expect((await save(MEMBER, DECLARE)).status).toBe(200);
        expect(tx.person.update.mock.calls[0][0].data).toMatchObject({ dateOfBirth: null, isDeclaredAdult: true });
    });

    it("writes no declaration beside a date stored under the household lock when the form leaves the date out", async () => {
        storedAge(MEMBER, NO_AGE, ADULT_DATED);
        expect((await save(MEMBER, { over25: true })).status).toBe(200);
        const { data } = tx.person.update.mock.calls[0][0];
        expect(data.isDeclaredAdult).toBe(false);
        expect(data).not.toHaveProperty("dateOfBirth");
    });
});

describe("PATCH /api/household/member — the caller's own record", () => {
    it.each([
        ["an under-18 date is stored", UNDER_18],
        ["they are recorded as a child whose age is owed", CHILD_TO_COME],
    ])("is read-only when %s under the household lock, writing nothing", async (_label, underLock) => {
        storedAge(LEAD, NO_AGE, underLock);
        await expectRefused(await save(LEAD, { name: "New Name" }), 403, "Youth profiles are read-only.");
    });

    it("answers with the read-only refusal before the over-25 one", async () => {
        storedAge(LEAD, NO_AGE, UNDER_18);
        await expectRefused(await save(LEAD, { dob: "", over25: true }), 403, "Youth profiles are read-only.");
    });

    it("saves when they still have no age", async () => {
        storedAge(LEAD, NO_AGE, NO_AGE);
        expect((await save(LEAD, { name: "New Name" })).status).toBe(200);
        expect(tx.person.update.mock.calls[0][0].data.name).toBe("New Name");
    });
});

describe("PATCH /api/household/member — an under-18 member", () => {
    it("still has other fields edited by a lead", async () => {
        storedAge(MEMBER, NO_AGE, UNDER_18);
        expect((await save(MEMBER, { name: "New Name" })).status).toBe(200);
        expect(tx.person.update.mock.calls[0][0].data.name).toBe("New Name");
    });

    it("gives the under-18 lead email the date stored under the household lock", async () => {
        storedAge(MEMBER, NO_AGE, UNDER_18);
        expect((await save(MEMBER, { dob: yearsAgo(15).toISOString().slice(0, 10) })).status).toBe(200);
        expect(notifyBoardOfYouthLeads).toHaveBeenCalledWith(tx, [{ id: MEMBER, dateOfBirth: UNDER_18.dateOfBirth }]);
    });
});
