/**
 * @jest-environment node
 *
 * The membership-audit household lists select only the household and lead columns
 * their pages show, so a household's address is never read.
 */
import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import { GET as complianceGET } from "@/app/api/membership-audit/compliance/route";
import { GET as missingContactGET } from "@/app/api/membership-audit/households-missing-contact/route";
import { GET as unclaimedGET } from "@/app/api/membership-audit/unclaimed-households/route";

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/membership/householdsMissingContact", () => ({
    ...jest.requireActual("@/lib/membership/householdsMissingContact"),
    findHouseholdsMissingValidContact: jest.fn().mockResolvedValue([10]),
}));

const householdFindMany = jest.fn();
const processFindMany = jest.fn();
const personFindMany = jest.fn();
// Every other query answers empty: the compliance route reaches its household read
// with one household waiting for its background check and nothing else.
jest.mock("@/lib/prisma", () => {
    const emptyModel = new Proxy({}, { get: (_t, method) => async () => (String(method) === "findMany" ? [] : null) });
    const models: Record<string, unknown> = {
        household: { findMany: (...a: unknown[]) => householdFindMany(...a) },
        orgMembershipProcess: { findMany: (...a: unknown[]) => processFindMany(...a) },
        person: { findMany: (...a: unknown[]) => personFindMany(...a), findUnique: async () => ({ householdId: 99 }) },
    };
    return { __esModule: true, default: new Proxy(models, { get: (t, model: string) => t[model] ?? emptyModel }) };
});

const LEAD = { id: 2, name: "Lead", phone: "5550000", email: "lead@example.com", lastBackgroundCheck: null };

const req = (path: string) => new Request(`http://localhost${path}`, { headers: { cookie: "x=1" } }) as unknown as NextRequest;
const sortedKeys = (o: object) => Object.keys(o).sort();

beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(getServerSession).mockResolvedValue({ user: { id: 99, isBoardMember: true } });
    processFindMany.mockImplementation(async (args: { where: { status?: unknown } }) =>
        args.where.status === "PENDING_BG_CLEARANCE" ? [{ orgMembership: { householdId: 10 } }] : []);
    personFindMany.mockResolvedValue([]);
    householdFindMany.mockResolvedValue([{ id: 10, name: "Smith", householdMembers: [LEAD], emergencyContacts: [] }]);
});

describe("GET /api/membership-audit/compliance", () => {
    it("selects the household's id, name and lead columns", async () => {
        expect((await complianceGET(req("/api/membership-audit/compliance"))).status).toBe(200);

        const args = householdFindMany.mock.calls[0][0];
        expect(args).not.toHaveProperty("include");
        expect(sortedKeys(args.select)).toEqual(["householdMembers", "id", "name"]);
        expect(sortedKeys(args.select.householdMembers.select)).toEqual(["email", "id", "lastBackgroundCheck", "name", "phone"]);
    });

    it("ships each household with the fields the compliance page reads", async () => {
        const body = await (await complianceGET(req("/api/membership-audit/compliance"))).json();

        expect(sortedKeys(body.households[0])).toEqual(["id", "lastBackgroundCheck", "leads", "name", "reasons"]);
        expect(body.households[0].reasons).toEqual(["STUCK_BG_CLEARANCE"]);
    });
});

describe("GET /api/membership-audit/households-missing-contact", () => {
    it("selects the household's id, name, lead contact columns and what makes a contact invalid", async () => {
        const res = await missingContactGET(req("/api/membership-audit/households-missing-contact"));
        expect(res.status).toBe(200);

        const args = householdFindMany.mock.calls[0][0];
        expect(args).not.toHaveProperty("include");
        expect(sortedKeys(args.select)).toEqual(["emergencyContacts", "householdMembers", "id", "name"]);
        expect(sortedKeys(args.select.householdMembers.select)).toEqual(["email", "id", "name", "phone"]);
        expect(sortedKeys(args.select.emergencyContacts.select)).toEqual(["conflictParticipantId", "id", "name", "phone"]);
        expect(sortedKeys((await res.json()).households[0])).toEqual(["contacts", "id", "leads", "name"]);
    });

    it("ships why each contact isn't valid, without its phone number", async () => {
        personFindMany.mockResolvedValue([{ id: 2, name: "Lead" }]);
        householdFindMany.mockResolvedValue([{
            id: 10, name: "Smith", householdMembers: [LEAD],
            emergencyContacts: [
                { id: 1, name: "Aunt May", phone: "", conflictParticipantId: null },
                { id: 3, name: "", phone: "555-0101", conflictParticipantId: null },
                { id: 4, name: "Leah", phone: "555-0000", conflictParticipantId: 2 },
            ],
        }]);

        const res = await missingContactGET(req("/api/membership-audit/households-missing-contact"));

        expect((await res.json()).households[0].contacts).toEqual([
            { id: 1, name: "Aunt May", isPhoneMissing: true, memberName: null },
            { id: 3, name: "", isPhoneMissing: false, memberName: null },
            { id: 4, name: "Leah", isPhoneMissing: false, memberName: "Lead" },
        ]);
    });
});

describe("GET /api/membership-audit/unclaimed-households", () => {
    it("selects the household's id, name and each member's id, name and email", async () => {
        const res = await unclaimedGET(req("/api/membership-audit/unclaimed-households"));
        expect(res.status).toBe(200);

        const args = householdFindMany.mock.calls[0][0];
        expect(args).not.toHaveProperty("include");
        expect(sortedKeys(args.select)).toEqual(["householdMembers", "id", "name"]);
        expect(args.select.householdMembers).toEqual({ select: { id: true, name: true, email: true } });
        expect((await res.json()).households).toEqual([{ id: 10, name: "Smith", members: [{ id: 2, name: "Lead", email: "lead@example.com" }] }]);
    });
});
