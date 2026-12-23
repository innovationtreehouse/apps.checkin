/**
 * @jest-environment node
 *
 * Volunteer designations are confirmed by the Board onto a household, so
 * member-side email writes refuse any address that canonically matches a stored
 * designation.
 */

import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { PATCH as householdPATCH } from "@/app/api/household/route";
import { PATCH as memberPATCH } from "@/app/api/household/member/route";
import { ArchivedHouseholdError, lockLiveHouseholds } from "@/lib/household/archiveGuard";
import { logBackendError } from "@/lib/logger";
import { PHONE_ERROR } from "@/lib/phone";

// The archived-household guard has its own tests; here every household is live.
jest.mock("@/lib/household/archiveGuard", () => ({
    ...jest.requireActual("@/lib/household/archiveGuard"),
    lockLiveHouseholds: jest.fn(),
    lockLiveHouseholdsOf: jest.fn(),
}));

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/logger", () => ({ logger: { error: jest.fn() }, logBackendError: jest.fn() }));
jest.mock("@/lib/person/mailAliases", () => ({ removeAliasesForSignInEmail: jest.fn() }));
jest.mock("@/lib/getFullAttendance", () => ({ invalidateAttendanceCache: jest.fn() }));
jest.mock("@/lib/emergencyContacts/service", () => ({ reconcileAndWarn: jest.fn().mockResolvedValue(null) }));
jest.mock("@/lib/person/mintId", () => ({ mintPersonId: jest.fn().mockResolvedValue(99) }));
jest.mock("@/lib/household/leads", () => ({
    ...jest.requireActual("@/lib/household/leads"),
    householdLeadship: jest.fn(),
    setsHouseholdAges: jest.fn().mockResolvedValue(true),
}));

const tx = {
    person: { update: jest.fn(), create: jest.fn(), findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
    auditLog: { create: jest.fn() },
    emailOutbox: { updateMany: jest.fn() },
};
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        person: { findUnique: jest.fn() },
        volunteerDesignation: { findMany: jest.fn() },
        boardSettings: { findUnique: jest.fn() },
        $transaction: jest.fn((fn: (t: unknown) => unknown) => fn(tx)),
    },
}));

const { householdLeadship } = jest.requireMock("@/lib/household/leads") as { householdLeadship: jest.Mock };
const mockSession = getServerSession as jest.Mock;
const findPerson = prisma.person.findUnique as jest.Mock;
const findDesignations = prisma.volunteerDesignation.findMany as jest.Mock;
const findSettings = prisma.boardSettings.findUnique as jest.Mock;

const REFUSAL = "That email address can't be added here. To use it, email the board at board@example.org.";

const LEAD = 1;
const KID = 3;

function call(handler: (req: NextRequest) => Promise<Response>, path: string, body: Record<string, unknown>) {
    return handler(new Request(`http://localhost${path}`, { method: "PATCH", body: JSON.stringify(body) }) as unknown as NextRequest);
}

beforeEach(() => {
    jest.clearAllMocks();
    mockSession.mockResolvedValue({ user: { id: LEAD, householdId: 10, email: "lead@example.com" } });
    householdLeadship.mockResolvedValue({ householdId: 10, isLead: true });
    findDesignations.mockResolvedValue([{ email: "volunteer@gmail.com" }]);
    findSettings.mockResolvedValue({ emailFromAddress: null, emailReplyToAddress: "Board <board@example.org>" });
    tx.person.update.mockImplementation(({ where }) => Promise.resolve({ id: where.id }));
    tx.person.create.mockImplementation(({ data }) => Promise.resolve({ id: data.id, householdId: data.householdId, email: data.email ?? null, name: data.name }));
});

const NOT_TRUSTED = { roles: [], budgetOwnersOwned: [], budgetOwnerTreasurerships: [], programsLed: [], instancesLed: [], toolStatuses: [] };

describe("PATCH /api/household/member — designated address", () => {
    beforeEach(() => findPerson.mockResolvedValue({ id: KID, householdId: 10, email: "kid@example.com", household: { orgMembership: null }, _count: { accounts: 0 }, ...NOT_TRUSTED }));

    it("saves other edits when the stored designated email is resent unchanged", async () => {
        findPerson.mockResolvedValue({ id: KID, householdId: 10, email: "volunteer@gmail.com", household: { orgMembership: null }, _count: { accounts: 0 }, ...NOT_TRUSTED });
        const res = await call(memberPATCH, "/api/household/member", { personId: KID, email: "Volunteer@gmail.com", phone: "5555550123" });
        expect(res.status).toBe(200);
        expect(tx.person.update).toHaveBeenCalled();
    });

    it("refuses an address that canonically matches a designation", async () => {
        const res = await call(memberPATCH, "/api/household/member", { personId: KID, email: "Volun.teer+x@googlemail.com" });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe(REFUSAL);
        expect(tx.person.update).not.toHaveBeenCalled();
    });

    it("still saves an undesignated address", async () => {
        const res = await call(memberPATCH, "/api/household/member", { personId: KID, email: "kid@example.com" });
        expect(res.status).toBe(200);
        expect(tx.person.update).toHaveBeenCalled();
    });

    it("still clears an email", async () => {
        const res = await call(memberPATCH, "/api/household/member", { personId: KID, email: "" });
        expect(res.status).toBe(200);
    });
});

describe("PATCH /api/household — adding a member with a designated address", () => {
    const member = { memberName: "New Person", memberOver25: true };

    it("refuses an address that canonically matches a designation", async () => {
        const res = await call(householdPATCH, "/api/household", { ...member, memberEmail: "VOLUNTEER@gmail.com" });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe(REFUSAL);
        expect(tx.person.create).not.toHaveBeenCalled();
    });

    it("still adds a member with an undesignated address", async () => {
        const res = await call(householdPATCH, "/api/household", { ...member, memberEmail: "new@example.com" });
        expect(res.status).toBe(200);
        expect(tx.person.create).toHaveBeenCalled();
        expect(await res.json()).toEqual({
            member: { id: 99, householdId: 10, email: "new@example.com", name: "New Person" },
            warning: null,
        });
    });
});

describe("PATCH /api/household — an invalid email", () => {
    it("refuses a member email that is not an address and creates no person", async () => {
        const res = await call(householdPATCH, "/api/household", { memberName: "New Person", memberOver25: true, memberEmail: "not-an-email" });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe("Invalid email format");
        expect(tx.person.create).not.toHaveBeenCalled();
    });
});

describe("PATCH /api/household — an unexpected failure", () => {
    it("is logged and answered without its details, not blamed on the email", async () => {
        const quiet = jest.spyOn(console, "error").mockImplementation(() => {});
        const failure = new Error("database went away");
        tx.person.create.mockRejectedValueOnce(failure);

        const res = await call(householdPATCH, "/api/household", { memberName: "New Person", memberOver25: true, memberEmail: "new@example.com" });

        expect(res.status).toBe(500);
        expect(await res.json()).toEqual({ error: "Internal Server Error" });
        expect(logBackendError).toHaveBeenCalledWith(failure, "PATCH /api/household");
        quiet.mockRestore();
    });
});

describe("PATCH /api/household/member — an invalid field", () => {
    it.each([
        ["phone number", { phone: "555-0123" }, PHONE_ERROR],
        ["nickname", { nickname: 42 }, "Invalid nickname"],
    ])("refuses the whole edit for an invalid %s and saves nothing", async (_label, field, message) => {
        findPerson.mockResolvedValue({ id: KID, householdId: 10, email: "kid@example.com", household: { orgMembership: null }, _count: { accounts: 0 }, ...NOT_TRUSTED });
        const res = await call(memberPATCH, "/api/household/member", { personId: KID, name: "Renamed", ...field });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe(message);
        expect(tx.person.update).not.toHaveBeenCalled();
    });
});

describe("PATCH /api/household — a body that is not JSON", () => {
    it.each([["empty", undefined], ["malformed", "{"]])("refuses an %s body as a missing name", async (_label, raw) => {
        const res = await householdPATCH(new Request("http://localhost/api/household", { method: "PATCH", body: raw }) as unknown as NextRequest);
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe("Name is required");
        expect(tx.person.create).not.toHaveBeenCalled();
    });
});

describe("an archived household", () => {
    beforeEach(() => (lockLiveHouseholds as jest.Mock).mockRejectedValueOnce(new ArchivedHouseholdError()));

    it("adds no member", async () => {
        const res = await call(householdPATCH, "/api/household", { memberName: "New Person", memberOver25: true });
        expect(res.status).toBe(409);
        expect((await res.json()).error).toContain("archived");
        expect(tx.person.create).not.toHaveBeenCalled();
    });

    it("edits no member", async () => {
        findPerson.mockResolvedValue({ id: KID, householdId: 10, email: "kid@example.com", household: { orgMembership: null }, _count: { accounts: 0 }, ...NOT_TRUSTED });
        const res = await call(memberPATCH, "/api/household/member", { personId: KID, phone: "5555550123" });
        expect(res.status).toBe(409);
        expect(tx.person.update).not.toHaveBeenCalled();
    });
});
