/**
 * @jest-environment node
 *
 * Designating an address that belongs to a sign-in-verified person already in the
 * app shows the Board that person's household, and only the Board's explicit
 * confirm sets the household's OrgMembership.isVolunteerFamily (audited). Any other
 * address is stored as a designation (the membership fee preload). Every response lists
 * every person on file with the address.
 */

import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { DELETE, POST } from "@/app/api/settings/membership/volunteer-designations/route";
import { ARCHIVED_HOUSEHOLD_REFUSAL } from "@/lib/household/archiveGuard";
import { logBackendError } from "@/lib/logger";

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/logger", () => ({ ...jest.requireActual("@/lib/logger"), logBackendError: jest.fn() }));
jest.mock("@/lib/membership/selfGrantGuard", () => ({ refuseSelfGrant: jest.fn().mockResolvedValue(false), SELF_GRANT_REFUSAL_MESSAGE: "refused" }));

const designationDelegate = { findMany: jest.fn(), create: jest.fn(), findUnique: jest.fn(), deleteMany: jest.fn() };
const tx = {
    $queryRaw: jest.fn().mockResolvedValue([{ status: "ACTIVE", archivedAt: null }]),
    orgMembership: { update: jest.fn() },
    auditLog: { create: jest.fn() },
    volunteerDesignation: designationDelegate,
};
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        // A getter: jest hoists this factory above the const it reads.
        get volunteerDesignation() { return designationDelegate; },
        person: { findMany: jest.fn() },
        $transaction: jest.fn((fn: (t: unknown) => unknown) => fn(tx)),
    },
}));

const mockSession = getServerSession as jest.Mock;
const findDesignations = prisma.volunteerDesignation.findMany as jest.Mock;
const createDesignation = prisma.volunteerDesignation.create as jest.Mock;
const findPeople = prisma.person.findMany as jest.Mock;

const BOARD = 7;
const person = (email: string, householdId: number, orgMembership: { id: number; status?: string; isVolunteerFamily: boolean } | null, signedIn = true) => ({
    name: "Pat Example",
    email,
    _count: { accounts: signedIn ? 1 : 0 },
    household: { id: householdId, name: "Example Household", orgMembership },
});

function post(body: Record<string, unknown>) {
    return POST(new Request("http://localhost/api/settings/membership/volunteer-designations", {
        method: "POST",
        body: JSON.stringify(body),
    }) as unknown as NextRequest);
}

beforeEach(() => {
    jest.clearAllMocks();
    mockSession.mockResolvedValue({ user: { id: BOARD, isBoardMember: true } });
    findDesignations.mockResolvedValue([]);
    findPeople.mockResolvedValue([]);
    createDesignation.mockImplementation(({ data }) => Promise.resolve({ id: 1, ...data }));
});

describe("POST volunteer-designations — existing person", () => {
    beforeEach(() => findPeople.mockResolvedValue([person("pat.example@gmail.com", 20, { id: 30, isVolunteerFamily: false })]));

    it("answers a confirm whose write fails as an error, never as marked", async () => {
        const quiet = jest.spyOn(console, "error").mockImplementation(() => {});
        const failure = new Error("database went away");
        findPeople.mockResolvedValue([person("pat@example.com", 20, { id: 30, isVolunteerFamily: false })]);
        tx.orgMembership.update.mockRejectedValueOnce(failure);

        const res = await post({ email: "pat@example.com", confirmHouseholdId: 20 });
        quiet.mockRestore();

        expect(res.status).toBe(500);
        expect(await res.json()).toEqual({ error: "Internal Server Error" });
        expect(logBackendError).toHaveBeenCalledWith(failure, "POST /api/settings/membership/volunteer-designations");
    });

    it("shows the canonical match and writes nothing without a confirm", async () => {
        const res = await post({ email: "PatExample+x@googlemail.com" });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
            requiresConfirmation: true,
            match: { personName: "Pat Example", householdId: 20, householdName: "Example Household", isVolunteerFamily: false },
            matches: [{ personName: "Pat Example", householdId: 20, householdName: "Example Household", hasMembership: true, isVolunteerFamily: false, signInVerified: true }],
        });
        expect(tx.orgMembership.update).not.toHaveBeenCalled();
        expect(createDesignation).not.toHaveBeenCalled();
    });

    it("sets the household's isVolunteerFamily on confirm, audited, and stores no designation", async () => {
        const res = await post({ email: "patexample@gmail.com", confirmHouseholdId: 20 });
        expect(res.status).toBe(200);
        expect(tx.orgMembership.update).toHaveBeenCalledWith({ where: { id: 30 }, data: { isVolunteerFamily: true } });
        expect(tx.auditLog.create).toHaveBeenCalledWith({
            data: expect.objectContaining({
                actorId: BOARD,
                action: "EDIT",
                tableName: "OrgMembership",
                affectedEntityId: 30,
                secondaryAffectedEntity: 20,
                oldData: { isVolunteerFamily: false },
                newData: { isVolunteerFamily: true },
            }),
        });
        expect(createDesignation).not.toHaveBeenCalled();
    });

    it("refuses a confirm for a household the address does not match", async () => {
        const res = await post({ email: "patexample@gmail.com", confirmHouseholdId: 21 });
        expect(res.status).toBe(409);
        expect(tx.orgMembership.update).not.toHaveBeenCalled();
        expect(createDesignation).not.toHaveBeenCalled();
    });

    it("refuses an address that matches people in more than one household", async () => {
        findPeople.mockResolvedValue([
            person("pat.example@gmail.com", 20, { id: 30, isVolunteerFamily: false }),
            person("patexample@gmail.com", 22, { id: 32, isVolunteerFamily: false }),
        ]);
        const res = await post({ email: "patexample@gmail.com", confirmHouseholdId: 20 });
        expect(res.status).toBe(409);
        expect((await res.json()).matches.map((m: { householdId: number }) => m.householdId)).toEqual([20, 22]);
        expect(tx.orgMembership.update).not.toHaveBeenCalled();
        expect(createDesignation).not.toHaveBeenCalled();
    });

    it("confirms only the signed-in holder's household and lists the other holder", async () => {
        findPeople.mockResolvedValue([
            person("patexample@gmail.com", 22, { id: 32, isVolunteerFamily: false }, false),
            person("pat.example@gmail.com", 20, { id: 30, isVolunteerFamily: false }),
        ]);
        const res = await post({ email: "patexample@gmail.com" });
        const body = await res.json();
        expect(body.match.householdId).toBe(20);
        expect(body.matches).toEqual([
            expect.objectContaining({ householdId: 22, signInVerified: false }),
            expect.objectContaining({ householdId: 20, signInVerified: true }),
        ]);
    });
});

describe("POST volunteer-designations — membership status", () => {
    it.each([undefined, 20])("refuses a denied household's mark (confirmHouseholdId %s)", async (confirmHouseholdId) => {
        findPeople.mockResolvedValue([person("pat@example.com", 20, { id: 30, status: "DENIED", isVolunteerFamily: false })]);
        const res = await post({ email: "pat@example.com", confirmHouseholdId });
        expect(res.status).toBe(409);
        expect((await res.json()).error).toMatch(/denied membership/);
        expect(tx.orgMembership.update).not.toHaveBeenCalled();
        expect(createDesignation).not.toHaveBeenCalled();
    });

    it("marks a revoked household on confirm", async () => {
        findPeople.mockResolvedValue([person("pat@example.com", 20, { id: 30, status: "REVOKED", isVolunteerFamily: false })]);
        const res = await post({ email: "pat@example.com", confirmHouseholdId: 20 });
        expect(res.status).toBe(200);
        expect(tx.orgMembership.update).toHaveBeenCalledWith({ where: { id: 30 }, data: { isVolunteerFamily: true } });
    });

    it("refuses to mark an archived household, and writes nothing", async () => {
        findPeople.mockResolvedValue([person("pat@example.com", 20, { id: 30, status: "ACTIVE", isVolunteerFamily: false })]);
        // The membership lock, then the household lock, which finds no live row.
        tx.$queryRaw.mockResolvedValueOnce([{ status: "ACTIVE" }]).mockResolvedValueOnce([]);
        const res = await post({ email: "pat@example.com", confirmHouseholdId: 20 });
        expect(tx.orgMembership.update).not.toHaveBeenCalled();
        expect(tx.auditLog.create).not.toHaveBeenCalled();
        expect(res.status).toBe(409);
        expect((await res.json()).error).toBe(ARCHIVED_HOUSEHOLD_REFUSAL);
    });
});

describe("POST volunteer-designations — no household membership to set", () => {
    it("stores a designation when nobody in the app has the address", async () => {
        const res = await post({ email: "newcomer@example.com" });
        expect(res.status).toBe(201);
        expect(createDesignation).toHaveBeenCalledWith({ data: { email: "newcomer@example.com", createdById: BOARD } });
        expect(tx.orgMembership.update).not.toHaveBeenCalled();
    });

    it("stores a designation, never confirming, when the only holder has not signed in", async () => {
        findPeople.mockResolvedValue([person("pat@example.com", 20, { id: 30, isVolunteerFamily: false }, false)]);
        const res = await post({ email: "pat@example.com", confirmHouseholdId: 20 });
        expect(res.status).toBe(201);
        expect((await res.json()).matches).toEqual([expect.objectContaining({ householdId: 20, hasMembership: true, signInVerified: false })]);
        expect(createDesignation).toHaveBeenCalled();
        expect(tx.orgMembership.update).not.toHaveBeenCalled();
    });

    it("stores a designation when the matching household has no membership yet", async () => {
        findPeople.mockResolvedValue([person("pat@example.com", 20, null)]);
        const res = await post({ email: "pat@example.com" });
        expect(res.status).toBe(201);
        expect(createDesignation).toHaveBeenCalled();
        expect(tx.orgMembership.update).not.toHaveBeenCalled();
    });
});

describe("DELETE volunteer-designations", () => {
    const remove = (id: number) => DELETE(new Request(`http://localhost/api/settings/membership/volunteer-designations?id=${id}`, { method: "DELETE" }) as unknown as NextRequest);

    it("removes the designation and audits the removal against the Board member", async () => {
        designationDelegate.findUnique.mockResolvedValue({ id: 5, email: "vol@example.com" });
        designationDelegate.deleteMany.mockResolvedValue({ count: 1 });
        expect((await remove(5)).status).toBe(200);
        expect(designationDelegate.deleteMany).toHaveBeenCalledWith({ where: { id: 5 } });
        expect(tx.auditLog.create).toHaveBeenCalledWith({
            data: { actorId: BOARD, actorSystem: null, action: "DELETE", tableName: "VolunteerDesignation", affectedEntityId: 5, oldData: { email: "vol@example.com" } },
        });
    });

    it("writes no audit row when the designation is already gone", async () => {
        designationDelegate.findUnique.mockResolvedValue(null);
        expect((await remove(5)).status).toBe(200);
        expect(designationDelegate.deleteMany).not.toHaveBeenCalled();
        expect(tx.auditLog.create).not.toHaveBeenCalled();
    });
});
