/**
 * @jest-environment node
 *
 * GET /api/household: a lead sees every member's details; a member who is not a
 * lead sees the household's name and address, their own record, and only the
 * other members' names (CONTACTS.6-d2, d3, d5). Being a sysadmin changes nothing.
 */

import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { GET } from "@/app/api/household/route";

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/logger", () => ({ logBackendError: jest.fn() }));
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        person: { findUnique: jest.fn(), findMany: jest.fn() },
        household: { findUnique: jest.fn().mockResolvedValue(null) },
        boardSettings: { findUnique: jest.fn() },
    },
}));

const mockSession = getServerSession as jest.Mock;
const HH = 10;
const LEAD = 1;
const MEMBER = 2;
const CHILD = 3;

function member(id: number, isHouseholdLead: boolean) {
    return {
        id,
        householdId: HH,
        name: `Person ${id}`,
        nickname: null,
        email: `p${id}@example.com`,
        phone: "5551112222",
        dateOfBirth: new Date("2012-01-01"),
        isDeclaredAdult: false,
        allergies: "peanuts",
        isHouseholdLead,
        canAccessStaging: false,
        lastBackgroundCheck: null,
        _count: { accounts: 0, roles: 0, programsLed: 0, programVolunteers: 0, bgAttestationsAsSubject: 0, personBgProcesses: 0, toolStatuses: 0 },
        budgetOwnersOwned: [],
        budgetOwnerTreasurerships: [],
        instancesLed: [],
        household: { orgMembership: null },
    };
}

const ADDRESS = { line1: "1 Main St", line2: null, city: "Austin", state: "TX", postalCode: "78701" };

function signInAs(id: number, { isSysadmin = false } = {}) {
    mockSession.mockResolvedValue({ user: { id, householdId: HH, isSysadmin } });
    (prisma.person.findMany as jest.Mock).mockResolvedValue([{ id: LEAD }, { id: MEMBER }, { id: CHILD }]);
    (prisma.person.findUnique as jest.Mock).mockImplementation((args) => {
        if (!args.select.household) return Promise.resolve({ householdId: HH, isHouseholdLead: id === LEAD, isSysadmin });
        return Promise.resolve({
            household: {
                id: HH,
                name: "Test Household",
                ...ADDRESS,
                orgMembership: null,
                householdMembers: [member(LEAD, true), member(MEMBER, false), member(CHILD, false)],
            },
        });
    });
}

async function members(): Promise<{ household: Record<string, unknown> & { householdMembers: Record<string, unknown>[] } }> {
    const res = await GET(new Request("http://localhost/api/household") as unknown as NextRequest);
    expect(res.status).toBe(200);
    return res.json();
}

const DETAILS = ["email", "phone", "dateOfBirth", "isDeclaredAdult", "allergies"];
const nameOnly = (id: number, isHouseholdLead: boolean) => ({ id, householdId: HH, name: `Person ${id}`, nickname: null, isHouseholdLead });

beforeEach(() => jest.clearAllMocks());

describe("GET /api/household by lead status", () => {
    it("gives a lead every member's details", async () => {
        signInAs(LEAD);
        const { household } = await members();
        for (const m of household.householdMembers) {
            for (const field of DETAILS) expect([m.id, field, field in m]).toEqual([m.id, field, true]);
        }
        expect(household.householdMembers[2].allergies).toBe("peanuts");
        expect(household.householdMembers[2].email).toBe(`p${CHILD}@example.com`);
    });

    it("gives a member who is not a lead the address, their own record, and only the others' names", async () => {
        signInAs(MEMBER);
        const { household } = await members();
        expect(household).toMatchObject({ name: "Test Household", ...ADDRESS });
        const [lead, self, child] = household.householdMembers;
        expect(lead).toEqual(nameOnly(LEAD, true));
        expect(child).toEqual(nameOnly(CHILD, false));
        expect(self).toMatchObject({ id: MEMBER, email: `p${MEMBER}@example.com`, allergies: "peanuts", phone: "5551112222" });
    });

    it("gives a sysadmin who is not a lead the same names-only view", async () => {
        signInAs(MEMBER, { isSysadmin: true });
        const { household } = await members();
        const [lead, , child] = household.householdMembers;
        expect(lead).toEqual(nameOnly(LEAD, true));
        expect(child).toEqual(nameOnly(CHILD, false));
    });
});
