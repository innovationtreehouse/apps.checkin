/**
 * @jest-environment node
 *
 * An unexpected failure in a household route reaches the error log the Board reads on
 * System Status, once and under the route's name. An expected refusal does not.
 */
import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { logBackendError } from "@/lib/logger";
import { ArchivedHouseholdError } from "@/lib/household/archiveGuard";
import { saveIntake } from "@/lib/membership/intake";
import { PATCH as settingsPATCH } from "@/app/api/household/settings/route";
import { DELETE as leadDELETE, POST as leadPOST } from "@/app/api/household/lead/route";
import { PATCH as memberPATCH } from "@/app/api/household/member/route";
import { POST as intakePOST } from "@/app/api/household/intake/route";
import { POST as contactPOST } from "@/app/api/household/emergency-contacts/route";
import { DELETE as contactDELETE, PATCH as contactPATCH } from "@/app/api/household/emergency-contacts/[contactId]/route";
import { GET as opsGET, POST as opsPOST } from "@/app/api/membership-ops/households/route";
import { PATCH as opsPATCH } from "@/app/api/membership-ops/households/[id]/route";

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() }, logBackendError: jest.fn() }));
jest.mock("@/lib/membership/intake", () => ({
    ...jest.requireActual("@/lib/membership/intake"),
    saveIntake: jest.fn(),
}));
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        person: { findUnique: jest.fn() },
        household: { findUnique: jest.fn(), findMany: jest.fn() },
        orgMembership: { findUnique: jest.fn() },
        boardSettings: { findUnique: jest.fn() },
        $transaction: jest.fn(),
    },
}));

const ME = 5;
const OTHER = 6;
const MY_HOUSEHOLD = 7;
const OPS_HOUSEHOLD = 10;
const GENERIC = "Internal Server Error";

const request = (method: string, path: string, body?: unknown) =>
    new Request(`http://localhost${path}`, { method, ...(body !== undefined && { body: JSON.stringify(body) }) }) as unknown as NextRequest;
const contactParams = { params: Promise.resolve({ contactId: "3" }) };
const contact = { name: "Aunt May", phone: "555-555-2000" };

const ROUTES: { route: string; call: () => Promise<Response>; message: string }[] = [
    { route: "PATCH /api/household/settings", message: GENERIC, call: () => settingsPATCH(request("PATCH", "/api/household/settings", { emergencyContactName: "Aunt May" })) },
    { route: "POST /api/household/lead", message: GENERIC, call: () => leadPOST(request("POST", "/api/household/lead", { personId: OTHER })) },
    { route: "DELETE /api/household/lead", message: GENERIC, call: () => leadDELETE(request("DELETE", "/api/household/lead", { personId: OTHER })) },
    { route: "PATCH /api/household/member", message: GENERIC, call: () => memberPATCH(request("PATCH", "/api/household/member", { personId: OTHER, name: "New Name" })) },
    { route: "POST /api/household/intake", message: GENERIC, call: () => intakePOST(request("POST", "/api/household/intake", {})) },
    { route: "POST /api/household/emergency-contacts", message: GENERIC, call: () => contactPOST(request("POST", "/api/household/emergency-contacts", contact)) },
    { route: "PATCH /api/household/emergency-contacts/[contactId]", message: GENERIC, call: () => contactPATCH(request("PATCH", "/api/household/emergency-contacts/3", contact), contactParams) },
    { route: "DELETE /api/household/emergency-contacts/[contactId]", message: GENERIC, call: () => contactDELETE(request("DELETE", "/api/household/emergency-contacts/3"), contactParams) },
    { route: "POST /api/membership-ops/households", message: "Failed to update membership", call: () => opsPOST(request("POST", "/api/membership-ops/households", { householdId: OPS_HOUSEHOLD, active: false, reason: "lapsed" })) },
    { route: "PATCH /api/membership-ops/households/[id]", message: "Failed to update household", call: () => opsPATCH(request("PATCH", "/api/membership-ops/households/10", { name: "New Name" }), { params: Promise.resolve({ id: "10" }) }) },
];
const listHouseholds = () => opsGET(request("GET", "/api/membership-ops/households"));

/** Makes the write each route attempts, and the household list's read, fail with this error. */
function failWith(error: Error) {
    (prisma.$transaction as jest.Mock).mockRejectedValue(error);
    (prisma.orgMembership.findUnique as jest.Mock).mockRejectedValue(error);
    (prisma.household.findMany as jest.Mock).mockRejectedValue(error);
    jest.mocked(saveIntake).mockRejectedValue(error);
}

beforeEach(() => {
    jest.clearAllMocks();
    // The intake error helper also writes an unexpected failure to the console.
    jest.spyOn(console, "error").mockImplementation(() => {});
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: ME, isBoardMember: true } });
    (prisma.person.findUnique as jest.Mock).mockImplementation(({ where }) => Promise.resolve({
        id: where.id,
        householdId: MY_HOUSEHOLD,
        isHouseholdLead: true,
        isSysadmin: false,
        isBoardMember: false,
        email: null,
        dateOfBirth: null,
        isDeclaredAdult: true,
        lastBackgroundCheck: null,
        canAccessStaging: false,
        household: { orgMembership: null },
        _count: { accounts: 0, roles: 0, programsLed: 0, programVolunteers: 0, bgAttestationsAsSubject: 0, personBgProcesses: 0, toolStatuses: 0 },
        budgetOwnersOwned: [],
        budgetOwnerTreasurerships: [],
        instancesLed: [],
    }));
    (prisma.household.findUnique as jest.Mock).mockResolvedValue({ id: OPS_HOUSEHOLD, name: "Test Household" });
    (prisma.boardSettings.findUnique as jest.Mock).mockResolvedValue(null);
});

afterEach(() => jest.restoreAllMocks());

describe.each(ROUTES)("$route", ({ route, call, message }) => {
    it("records an unexpected failure once, under its own name", async () => {
        const failure = new Error("database went away");
        failWith(failure);
        const res = await call();
        expect(res.status).toBe(500);
        expect((await res.json()).error).toBe(message);
        expect((logBackendError as jest.Mock).mock.calls).toEqual([[failure, route]]);
    });

    it("does not record the refusal for an archived household", async () => {
        failWith(new ArchivedHouseholdError());
        const res = await call();
        expect(res.status).toBe(409);
        expect(logBackendError).not.toHaveBeenCalled();
    });
});

describe("GET /api/membership-ops/households", () => {
    it("records an unexpected failure once, under its own name", async () => {
        const failure = new Error("database went away");
        failWith(failure);
        const res = await listHouseholds();
        expect(res.status).toBe(500);
        expect((await res.json()).error).toBe("Failed to fetch households");
        expect((logBackendError as jest.Mock).mock.calls).toEqual([[failure, "GET /api/membership-ops/households"]]);
    });

    it("does not record the refusal of a caller outside the Board and sysadmins", async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: ME } });
        const res = await listHouseholds();
        expect(res.status).toBe(403);
        expect(logBackendError).not.toHaveBeenCalled();
    });
});
