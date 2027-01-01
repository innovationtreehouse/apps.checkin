/**
 * @jest-environment node
 *
 * A staff add that names a parent who is not on file creates that parent, so it must give the
 * parent's age (a date of birth or over 25). A parent already on file needs none.
 *
 * Every person the add creates is audited in the transaction that creates them.
 */

import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { POST } from "@/app/api/membership-ops/people/route";
import { AGE_REQUIRED_REFUSAL } from "@/lib/person/adultDob";
import { HouseholdLeadYouthError } from "@/lib/household/leads";
import { logBackendError } from "@/lib/logger";
import { removeAliasesForSignInEmail } from "@/lib/person/mailAliases";
import { createInOwnHousehold } from "@/lib/person/ownHousehold";

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/logger", () => ({ logBackendError: jest.fn(), logger: { error: jest.fn() } }));
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        person: { findUnique: jest.fn(), create: jest.fn() },
        $transaction: jest.fn(),
    },
}));
jest.mock("@/lib/appSettings", () => ({ ...jest.requireActual("@/lib/appSettings"), orgToday: jest.fn().mockResolvedValue(new Date("2026-12-12")) }));
jest.mock("@/lib/roles", () => ({ ...jest.requireActual("@/lib/roles"), lockBoardRoles: jest.fn() }));
jest.mock("@/lib/membership/householdStatus", () => ({ ...jest.requireActual("@/lib/membership/householdStatus"), lockAndFindDeniedHousehold: jest.fn().mockResolvedValue(null) }));
jest.mock("@/lib/household/archiveGuard", () => ({ ...jest.requireActual("@/lib/household/archiveGuard"), lockLiveHouseholds: jest.fn() }));
jest.mock("@/lib/household/treehouseAccount", () => ({ ...jest.requireActual("@/lib/household/treehouseAccount"), isTreehouseHousehold: jest.fn().mockResolvedValue(false) }));
jest.mock("@/lib/membership/selfGrantGuard", () => ({ ...jest.requireActual("@/lib/membership/selfGrantGuard"), findSelfGrantRefusal: jest.fn().mockResolvedValue(null) }));
jest.mock("@/lib/person/mailAliases", () => ({ removeAliasesForSignInEmail: jest.fn() }));
jest.mock("@/lib/person/mintId", () => ({ mintPersonId: jest.fn().mockResolvedValue(500) }));
jest.mock("@/lib/person/ownHousehold", () => ({ createInOwnHousehold: jest.fn() }));
jest.mock("@/lib/emergencyContacts/service", () => ({ reconcileAndWarn: jest.fn().mockResolvedValue(null) }));

const findPerson = prisma.person.findUnique as jest.Mock;
const tx = { person: { create: jest.fn(), count: jest.fn().mockResolvedValue(1), findMany: jest.fn().mockResolvedValue([]) }, auditLog: { create: jest.fn() } };

function post(body: Record<string, unknown>) {
    return POST(new Request("http://localhost/api/membership-ops/people", { method: "POST", body: JSON.stringify(body) }) as unknown as NextRequest);
}

const CHILD = { name: "Kid", dob: "2015-01-01", parentEmail: "new.parent@example.com", parentName: "New Parent" };

beforeEach(() => {
    jest.clearAllMocks();
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 1, isSysadmin: true } });
    findPerson.mockResolvedValue(null);
    (prisma.$transaction as jest.Mock).mockImplementation((fn: (t: typeof tx) => unknown) => fn(tx));
});

describe("POST /api/membership-ops/people — a new parent's age", () => {
    it("refuses a parent not on file with neither a date of birth nor over 25, creating nothing", async () => {
        const res = await post(CHILD);
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual(expect.objectContaining({ error: AGE_REQUIRED_REFUSAL, fields: ["parentDob"] }));
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(prisma.person.create).not.toHaveBeenCalled();
    });

    it("asks nothing more of a parent already on file", async () => {
        findPerson.mockResolvedValue({ id: 7, householdId: 70 });
        const res = await post(CHILD);
        expect(res.status).not.toBe(400);
    });
});

describe("POST /api/membership-ops/people — a malformed parent's email", () => {
    it("answers 400, creating neither the parent nor the child", async () => {
        const res = await post({ ...CHILD, parentEmail: "new.parent@example", parentOver25: true });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe("Invalid parent email format");
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(createInOwnHousehold).not.toHaveBeenCalled();
    });
});

describe("POST /api/membership-ops/people — one email for the child and the parent", () => {
    it.each([
        ["a parent not on file", null],
        ["a parent already on file", { id: 7, householdId: 70 }],
    ])("answers 400 on the parent's email for %s, however it is typed, creating nothing", async (_label, onFile) => {
        findPerson.mockResolvedValue(onFile);

        const res = await post({ ...CHILD, email: "Shared@Example.com", parentEmail: "shared@example.com", parentOver25: true });

        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.error).toMatch(/participant and their parent can't share an email.*leave theirs blank/);
        expect(body.fields).toEqual(["parentEmail"]);
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });
});

describe("POST /api/membership-ops/people — removing receipt addresses", () => {
    it("removes both sign-in emails' aliases before it creates a new parent and the child", async () => {
        (createInOwnHousehold as jest.Mock).mockResolvedValue({ id: 502, householdId: 72, email: "new.parent@example.com", name: "New Parent" });
        tx.person.create.mockResolvedValue({ id: 500, householdId: 72, email: "kid@example.com", name: "Kid" });

        expect((await post({ ...CHILD, email: "kid@example.com", parentOver25: true })).status).toBe(200);

        const remove = removeAliasesForSignInEmail as jest.Mock;
        expect(remove.mock.calls.map(([, email]) => email)).toEqual(["new.parent@example.com", "kid@example.com"]);
        expect(remove.mock.invocationCallOrder[1]).toBeLessThan((createInOwnHousehold as jest.Mock).mock.invocationCallOrder[0]);
    });
});

describe("POST /api/membership-ops/people — an unreadable date of birth", () => {
    it.each([
        ["the person's", { ...CHILD, dob: "not-a-date", parentOver25: true }],
        ["the new parent's", { ...CHILD, parentDob: "not-a-date" }],
    ])("answers 400 to %s, creating nothing", async (_label, body) => {
        const res = await post(body);
        expect(res.status).toBe(400);
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(createInOwnHousehold).not.toHaveBeenCalled();
    });
});

describe("POST /api/membership-ops/people — someone under 18 in a household of their own", () => {
    it.each([
        ["a youth with no parent's email and no household", { name: "Kid", email: "kid@example.com", dob: "2015-01-01" }],
        ["a new parent who is under 18", { ...CHILD, parentDob: "2012-01-01" }],
    ])("answers 400 to %s, auditing nothing", async (_label, body) => {
        (createInOwnHousehold as jest.Mock).mockRejectedValueOnce(new HouseholdLeadYouthError(71, 501));

        const res = await post(body);

        expect(res.status).toBe(400);
        expect((await res.json()).error).toMatch(/under 18.*parent or guardian who is 18 or over.*household to join/);
        expect(tx.auditLog.create).not.toHaveBeenCalled();
        expect(logBackendError).not.toHaveBeenCalled();
    });
});

describe("POST /api/membership-ops/people — the audit row", () => {
    const BOARD_ID = 3;

    beforeEach(() => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: BOARD_ID, isBoardMember: true } });
    });

    it("writes one row naming the Board actor and the person added to an existing household", async () => {
        tx.person.create.mockResolvedValue({ id: 500, householdId: 70, email: "kid@example.com", name: "Kid" });

        const res = await post({ name: "Kid", email: "kid@example.com", over25: true, householdId: 70 });

        expect(res.status).toBe(200);
        expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
        expect(tx.auditLog.create).toHaveBeenCalledWith({
            data: {
                actorId: BOARD_ID,
                actorSystem: null,
                action: "EDIT",
                tableName: "Person",
                affectedEntityId: 500,
                newData: { householdId: 70, email: "kid@example.com", name: "Kid" },
            },
        });
    });

    it("writes one row for a person added in a household of their own", async () => {
        (createInOwnHousehold as jest.Mock).mockResolvedValue({ id: 501, householdId: 71, email: "solo@example.com", name: "Solo" });

        const res = await post({ name: "Solo", email: "solo@example.com", over25: true });

        expect(res.status).toBe(200);
        expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
        expect(tx.auditLog.create).toHaveBeenCalledWith({
            data: expect.objectContaining({ actorId: BOARD_ID, affectedEntityId: 501, newData: { householdId: 71, email: "solo@example.com", name: "Solo" } }),
        });
    });

    it("writes a row for a new parent and a row for the child, in one transaction", async () => {
        (createInOwnHousehold as jest.Mock).mockResolvedValue({ id: 502, householdId: 72, email: "new.parent@example.com", name: "New Parent" });
        tx.person.create.mockResolvedValue({ id: 500, householdId: 72, email: null, name: "Kid" });

        const res = await post({ ...CHILD, parentOver25: true });

        expect(res.status).toBe(200);
        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        expect(tx.auditLog.create).toHaveBeenCalledTimes(2);
        expect(tx.auditLog.create.mock.calls.map(([arg]) => arg.data)).toEqual([
            expect.objectContaining({ actorId: BOARD_ID, affectedEntityId: 502, newData: { householdId: 72, email: "new.parent@example.com", name: "New Parent" } }),
            expect.objectContaining({ actorId: BOARD_ID, affectedEntityId: 500, newData: { householdId: 72, email: null, name: "Kid" } }),
        ]);
    });
});

describe("POST /api/membership-ops/people — an age to come", () => {
    const board = { user: { id: 3, isBoardMember: true } };
    const signIn = (session: unknown) => (getServerSession as jest.Mock).mockResolvedValue(session);
    const joining = { name: "Kid", email: "kid@example.com", householdId: 70 };

    beforeEach(() => {
        tx.person.create.mockResolvedValue({ id: 500, householdId: 70, email: "kid@example.com", name: "Kid" });
        (createInOwnHousehold as jest.Mock).mockResolvedValue({ id: 502, householdId: 72, email: "new.parent@example.com", name: "New Parent" });
    });

    it.each(["ADULT", "CHILD"])("lets a Board member record %s with no age", async (ageToCome) => {
        signIn(board);
        expect((await post({ ...joining, ageToCome })).status).toBe(200);
        const { data } = tx.person.create.mock.calls[0][0];
        expect(data).toMatchObject({ ageToCome });
        expect(data.dateOfBirth ?? null).toBeNull();
        expect(data.isDeclaredAdult ?? false).toBe(false);
    });

    it("records a new parent as an adult, and refuses them as a child", async () => {
        signIn(board);
        const refused = await post({ ...CHILD, parentAgeToCome: "CHILD" });
        expect(refused.status).toBe(400);
        expect((await refused.json()).fields).toEqual(["parentDob"]);
        expect(createInOwnHousehold).not.toHaveBeenCalled();

        expect((await post({ ...CHILD, parentAgeToCome: "ADULT" })).status).toBe(200);
        expect(createInOwnHousehold).toHaveBeenCalledWith(tx, expect.objectContaining({ ageToCome: "ADULT" }));
    });

    it.each([
        ["the person", { ...joining, ageToCome: "ADULT" }],
        ["a new parent", { ...CHILD, parentAgeToCome: "ADULT" }],
    ])("refuses it for %s from a sysadmin off the Board, creating nothing", async (_label, body) => {
        const res = await post(body);
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe(AGE_REQUIRED_REFUSAL);
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it("answers 400 to a child with neither a parent nor a household, auditing nothing", async () => {
        signIn(board);
        (createInOwnHousehold as jest.Mock).mockRejectedValueOnce(new HouseholdLeadYouthError(71, 501));
        const res = await post({ name: "Kid", email: "kid@example.com", ageToCome: "CHILD" });
        expect(res.status).toBe(400);
        expect(createInOwnHousehold).toHaveBeenCalledWith(tx, expect.objectContaining({ ageToCome: "CHILD" }));
        expect(tx.auditLog.create).not.toHaveBeenCalled();
    });

    it.each(["ADULT", "CHILD"])("audits %s as the group recorded for the person added", async (ageToCome) => {
        signIn(board);
        tx.person.create.mockResolvedValue({ id: 500, householdId: 70, email: "kid@example.com", name: "Kid", ageToCome });
        expect((await post({ ...joining, ageToCome })).status).toBe(200);
        expect(tx.auditLog.create.mock.calls.map(([arg]) => arg.data)).toEqual([
            expect.objectContaining({ actorId: 3, affectedEntityId: 500, newData: { householdId: 70, email: "kid@example.com", name: "Kid", ageToCome } }),
        ]);
    });

    it("audits the group recorded for a new parent, and none for the child whose date is given", async () => {
        signIn(board);
        (createInOwnHousehold as jest.Mock).mockResolvedValue({ id: 502, householdId: 72, email: "new.parent@example.com", name: "New Parent", ageToCome: "ADULT" });
        tx.person.create.mockResolvedValue({ id: 500, householdId: 72, email: null, name: "Kid", ageToCome: null });
        expect((await post({ ...CHILD, parentAgeToCome: "ADULT" })).status).toBe(200);
        expect(tx.auditLog.create.mock.calls.map(([arg]) => arg.data)).toEqual([
            expect.objectContaining({ actorId: 3, affectedEntityId: 502, newData: { householdId: 72, email: "new.parent@example.com", name: "New Parent", ageToCome: "ADULT" } }),
            expect.objectContaining({ actorId: 3, affectedEntityId: 500, newData: { householdId: 72, email: null, name: "Kid" } }),
        ]);
    });

    it("lets an age given beside it win", async () => {
        signIn(board);
        expect((await post({ ...joining, dob: "2015-01-01", ageToCome: "ADULT" })).status).toBe(200);
        expect(tx.person.create.mock.calls[0][0].data).toMatchObject({ dateOfBirth: new Date("2015-01-01"), ageToCome: null });
    });
});
