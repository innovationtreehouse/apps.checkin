/**
 * @jest-environment node
 *
 * Once a household has a lead, only a lead sets or changes a member's date of
 * birth or over-25 declaration, their own included. A household with no lead is
 * unchanged. Adding or editing a member checks the caller's lead status again once it
 * holds the household lock.
 */

import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { PATCH as householdPATCH } from "@/app/api/household/route";
import { PATCH as memberPATCH } from "@/app/api/household/member/route";
import { AGE_LEAD_ONLY_REFUSAL, AGE_REQUIRED_REFUSAL } from "@/lib/person/adultDob";

// The archived-household guard has its own tests; here every household is live.
jest.mock("@/lib/household/archiveGuard", () => ({
    ...jest.requireActual("@/lib/household/archiveGuard"),
    lockLiveHouseholds: jest.fn(),
    lockLiveHouseholdsOf: jest.fn(),
}));

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/logger", () => ({ logger: { error: jest.fn() } }));
jest.mock("@/lib/person/mailAliases", () => ({ removeAliasesForSignInEmail: jest.fn() }));
jest.mock("@/lib/emergencyContacts/service", () => ({ reconcileAndWarn: jest.fn().mockResolvedValue(null) }));
jest.mock("@/lib/membership/boardAlerts", () => ({ notifyBoardOfYouthLeads: jest.fn().mockResolvedValue([]) }));
jest.mock("@/lib/person/mintId", () => ({ mintPersonId: jest.fn().mockResolvedValue(99) }));
jest.mock("@/lib/household/leads", () => ({
    ...jest.requireActual("@/lib/household/leads"),
    householdLeadship: jest.fn(),
}));

const tx = {
    person: { findFirst: jest.fn().mockResolvedValue({}), update: jest.fn(), create: jest.fn(), findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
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
const mockSession = getServerSession as jest.Mock;
const findPerson = prisma.person.findUnique as jest.Mock;
const findLeads = prisma.person.findMany as jest.Mock;

const LEAD = 1;
const NON_LEAD = 3;
const CHILD = 4;
const CHILD_DOB = new Date("2015-03-01");

function person(id: number, dateOfBirth: Date | null, isDeclaredAdult = false) {
    return {
        id,
        householdId: 10,
        email: null,
        dateOfBirth,
        isDeclaredAdult,
        isHouseholdLead: id === LEAD,
        lastBackgroundCheck: null,
        canAccessStaging: false,
        household: { orgMembership: { isVolunteerFamily: false } },
        _count: { accounts: 1, roles: 0, programsLed: 0, programVolunteers: 0, bgAttestationsAsSubject: 0, personBgProcesses: 0, toolStatuses: 0 },
        budgetOwnersOwned: [],
        budgetOwnerTreasurerships: [],
        instancesLed: [],
    };
}

function signInAs(id: number, isLead: boolean) {
    mockSession.mockResolvedValue({ user: { id, householdId: 10, email: `p${id}@example.com` } });
    householdLeadship.mockResolvedValue({ householdId: 10, isLead });
}

function call(handler: (req: NextRequest) => Promise<Response>, path: string, body: Record<string, unknown>) {
    return handler(new Request(`http://localhost${path}`, { method: "PATCH", body: JSON.stringify(body) }) as unknown as NextRequest);
}
const editMember = (body: Record<string, unknown>) => call(memberPATCH, "/api/household/member", body);
const addMember = (body: Record<string, unknown>) => call(householdPATCH, "/api/household", body);

beforeEach(() => {
    jest.clearAllMocks();
    findLeads.mockResolvedValue([{ id: LEAD }]);
    tx.person.findFirst.mockResolvedValue({});
    tx.person.findMany.mockResolvedValue([]);
    tx.person.update.mockImplementation(({ where }) => Promise.resolve({ id: where.id }));
    tx.person.create.mockImplementation(({ data }) => Promise.resolve({ id: data.id, email: null, name: data.name }));
});

describe("PATCH /api/household/member — ages in a household with a lead", () => {
    it("lets the lead change a member's date of birth", async () => {
        signInAs(LEAD, true);
        findPerson.mockResolvedValue(person(CHILD, CHILD_DOB));
        expect((await editMember({ personId: CHILD, dob: "2014-03-01" })).status).toBe(200);
        expect(tx.person.update.mock.calls[0][0].data.dateOfBirth).toEqual(new Date("2014-03-01"));
    });

    it("lets the lead change their own date of birth", async () => {
        signInAs(LEAD, true);
        findPerson.mockResolvedValue(person(LEAD, null));
        expect((await editMember({ personId: LEAD, dob: "", over25: true })).status).toBe(200);
    });

    it.each([
        ["a new date", { dob: "1990-01-01" }],
        ["an over-25 declaration", { dob: "", over25: true }],
    ])("refuses a non-lead setting their own age by %s, writing nothing", async (_label, fields) => {
        signInAs(NON_LEAD, false);
        findPerson.mockResolvedValue(person(NON_LEAD, null));
        const res = await editMember({ personId: NON_LEAD, ...fields });
        expect(res.status).toBe(403);
        expect((await res.json()).error).toBe(AGE_LEAD_ONLY_REFUSAL);
        expect(tx.person.update).not.toHaveBeenCalled();
    });

    it("lets a non-lead save other fields while the form resends their age unchanged", async () => {
        signInAs(NON_LEAD, false);
        findPerson.mockResolvedValue(person(NON_LEAD, null, true));
        expect((await editMember({ personId: NON_LEAD, name: "New Name", dob: "", over25: true })).status).toBe(200);
        expect(tx.person.update.mock.calls[0][0].data.name).toBe("New Name");
    });

    it("refuses the lead clearing a member's date of birth with no over-25 declaration, writing nothing", async () => {
        signInAs(LEAD, true);
        findPerson.mockResolvedValue(person(CHILD, CHILD_DOB));
        const res = await editMember({ personId: CHILD, dob: "", over25: false });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe(AGE_REQUIRED_REFUSAL);
        expect(tx.person.update).not.toHaveBeenCalled();
    });

    it.each(["ADULT", "CHILD"])("keeps the %s age still to come when the lead saves the form with no age given", async (ageToCome) => {
        signInAs(LEAD, true);
        findPerson.mockResolvedValue({ ...person(CHILD, null), ageToCome });
        expect((await editMember({ personId: CHILD, name: "Renamed", dob: "", over25: false })).status).toBe(200);
        expect(tx.person.update.mock.calls[0][0].data).not.toHaveProperty("ageToCome");
    });

    it("lets the lead edit other fields when the age fields are left out", async () => {
        signInAs(LEAD, true);
        findPerson.mockResolvedValue(person(CHILD, null));
        expect((await editMember({ personId: CHILD, name: "Renamed" })).status).toBe(200);
    });

    it("refuses a non-lead changing another member's date of birth", async () => {
        signInAs(NON_LEAD, false);
        findPerson.mockResolvedValue(person(CHILD, CHILD_DOB));
        const res = await editMember({ personId: CHILD, dob: "2014-03-01" });
        expect(res.status).toBe(403);
        expect(tx.person.update).not.toHaveBeenCalled();
    });
});

describe("PATCH /api/household/member — ages in a household with no lead", () => {
    beforeEach(() => findLeads.mockResolvedValue([]));

    it("lets a member set their own date of birth", async () => {
        signInAs(NON_LEAD, false);
        findPerson.mockResolvedValue(person(NON_LEAD, null));
        expect((await editMember({ personId: NON_LEAD, dob: "1990-01-01" })).status).toBe(200);
    });

    it("refuses a non-lead setting another member's date of birth", async () => {
        signInAs(NON_LEAD, false);
        findPerson.mockResolvedValue(person(CHILD, CHILD_DOB));
        expect((await editMember({ personId: CHILD, dob: "2014-03-01" })).status).toBe(403);
        expect(tx.person.update).not.toHaveBeenCalled();
    });
});

describe("PATCH /api/household/member — the caller stops leading before the edit takes the household lock", () => {
    beforeEach(() => {
        signInAs(LEAD, true);
        tx.person.findFirst.mockImplementation(({ where }) => Promise.resolve(where.isHouseholdLead ? null : { id: where.id }));
        tx.person.findMany.mockResolvedValue([{ id: NON_LEAD }]);
    });

    it.each([
        ["another member's name", CHILD, { name: "Renamed" }, "Only household leads can edit household members"],
        ["another member's age", CHILD, { dob: "2014-03-01" }, "Only household leads can edit household members"],
        ["their own age", LEAD, { dob: "1990-01-01" }, AGE_LEAD_ONLY_REFUSAL],
    ])("refuses an edit of %s, writing nothing", async (_label, personId, fields, message) => {
        findPerson.mockResolvedValue(person(personId, personId === CHILD ? CHILD_DOB : null));
        const res = await editMember({ personId, ...fields });
        expect(res.status).toBe(403);
        expect((await res.json()).error).toBe(message);
        expect(tx.person.update).not.toHaveBeenCalled();
        expect(tx.auditLog.create).not.toHaveBeenCalled();
    });

    it("still saves an edit of their own record that needs no lead", async () => {
        findPerson.mockResolvedValue(person(LEAD, null));
        expect((await editMember({ personId: LEAD, name: "New Name" })).status).toBe(200);
        expect(tx.person.update.mock.calls[0][0].data.name).toBe("New Name");
    });
});

describe("PATCH /api/household — adding a member", () => {
    const NEW_KID = { memberName: "New Kid", memberDob: "2016-01-01" };

    it("lets the lead add a member with a date of birth", async () => {
        signInAs(LEAD, true);
        expect((await addMember(NEW_KID)).status).toBe(200);
        expect(tx.person.create).toHaveBeenCalled();
    });

    it("refuses the lead adding a member with neither a date of birth nor an over-25 declaration, creating nothing", async () => {
        signInAs(LEAD, true);
        const res = await addMember({ memberName: "New Kid" });
        expect(res.status).toBe(400);
        expect(tx.person.create).not.toHaveBeenCalled();
    });

    it("lets the lead add an adult declared over 25", async () => {
        signInAs(LEAD, true);
        expect((await addMember({ memberName: "New Adult", memberOver25: true })).status).toBe(200);
        expect(tx.person.create.mock.calls[0][0].data.isDeclaredAdult).toBe(true);
    });

    it.each([
        ["with a lead", [{ id: LEAD }]],
        ["with no lead", []],
    ])("refuses a non-lead adding a member to a household %s, creating nothing", async (_label, leads) => {
        findLeads.mockResolvedValue(leads);
        signInAs(NON_LEAD, false);
        const res = await addMember(NEW_KID);
        expect(res.status).toBe(403);
        expect((await res.json()).error).toBe("Only household leads can add household members");
        expect(tx.person.create).not.toHaveBeenCalled();
    });
});

describe("PATCH /api/household — the caller stops leading before the add takes the household lock", () => {
    it("refuses the add, writing nothing", async () => {
        signInAs(LEAD, true);
        tx.person.findFirst.mockResolvedValue(null);
        const res = await addMember({ memberName: "New Kid", memberDob: "2016-01-01" });
        expect(res.status).toBe(403);
        expect((await res.json()).error).toBe("Only household leads can add household members");
        expect(tx.person.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: LEAD, householdId: 10, isHouseholdLead: true } }));
        expect(tx.person.create).not.toHaveBeenCalled();
        expect(tx.auditLog.create).not.toHaveBeenCalled();
    });
});

describe("an unreadable date of birth", () => {
    beforeEach(() => signInAs(LEAD, true));

    it("answers 400 to a member edit, writing nothing", async () => {
        findPerson.mockResolvedValue(person(CHILD, CHILD_DOB));
        expect((await editMember({ personId: CHILD, dob: "not-a-date" })).status).toBe(400);
        expect(tx.person.update).not.toHaveBeenCalled();
    });

    it("answers 400 to a member add, creating nothing", async () => {
        expect((await addMember({ memberName: "New Kid", memberDob: "not-a-date" })).status).toBe(400);
        expect(tx.person.create).not.toHaveBeenCalled();
    });
});

describe("an age to come", () => {
    const owing = (id: number, ageToCome: "ADULT" | "CHILD") => ({ ...person(id, null), ageToCome });

    it.each(["ADULT", "CHILD"])("refuses a lead adding a member as %s with no age, creating nothing", async (group) => {
        signInAs(LEAD, true);
        const res = await addMember({ memberName: "New", ageToCome: group, memberAgeToCome: group });
        expect(res.status).toBe(400);
        expect(tx.person.create).not.toHaveBeenCalled();
    });

    it.each(["ADULT", "CHILD"])("writes no %s a lead sends on a member edit", async (group) => {
        signInAs(LEAD, true);
        findPerson.mockResolvedValue(person(CHILD, null));
        await editMember({ personId: CHILD, name: "Renamed", ageToCome: group });
        for (const [{ data }] of tx.person.update.mock.calls) expect(data).not.toHaveProperty("ageToCome");
    });

    it("is cleared when any lead gives the child's birthdate", async () => {
        signInAs(LEAD, true);
        findPerson.mockResolvedValue(owing(CHILD, "CHILD"));
        expect((await editMember({ personId: CHILD, dob: "2015-05-01", over25: false })).status).toBe(200);
        expect(tx.person.update.mock.calls[0][0].data).toMatchObject({ dateOfBirth: new Date("2015-05-01"), ageToCome: null });
    });

    it("is cleared when the lead says an adult is over 25, but not a child", async () => {
        signInAs(LEAD, true);
        findPerson.mockResolvedValue(owing(NON_LEAD, "ADULT"));
        expect((await editMember({ personId: NON_LEAD, dob: null, over25: true })).status).toBe(200);
        expect(tx.person.update.mock.calls[0][0].data).toMatchObject({ isDeclaredAdult: true, ageToCome: null });

        tx.person.update.mockClear();
        findPerson.mockResolvedValue(owing(CHILD, "CHILD"));
        expect((await editMember({ personId: CHILD, dob: null, over25: true })).status).toBe(400);
        expect(tx.person.update).not.toHaveBeenCalled();
    });

    it("stays for a non-lead who tries to give their own", async () => {
        signInAs(NON_LEAD, false);
        findPerson.mockResolvedValue(owing(NON_LEAD, "ADULT"));
        const res = await editMember({ personId: NON_LEAD, dob: null, over25: true });
        expect(res.status).toBe(403);
        expect((await res.json()).error).toBe(AGE_LEAD_ONLY_REFUSAL);
    });
});
