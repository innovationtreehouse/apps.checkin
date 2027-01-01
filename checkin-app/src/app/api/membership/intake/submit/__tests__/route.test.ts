/**
 * @jest-environment node
 */
/** Only a household lead submits its membership application; no role stands in for being one. */
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { POST } from "@/app/api/membership/intake/submit/route";

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: { person: { findUnique: jest.fn() }, $transaction: jest.fn() },
}));

const ME = 7;

/** Submits an application still missing its details, as a person with these flags. */
async function submitAs(flags: { isHouseholdLead?: boolean; isSysadmin?: boolean; isBoardMember?: boolean }) {
    const me = { id: ME, name: "Pat Example", householdId: 3, isHouseholdLead: false, ...flags };
    (getServerSession as jest.Mock).mockResolvedValue({ user: me });
    (prisma.person.findUnique as jest.Mock).mockResolvedValue({
        ...me,
        household: {
            id: 3, line1: null, city: null, state: null, postalCode: null,
            householdMembers: [me], emergencyContacts: [],
            orgMembership: { id: 5, processes: [{ id: 20, kind: "INITIAL", status: "INTAKE" }] },
        },
    });
    const res = await POST(new Request("http://localhost/api/membership/intake/submit", { method: "POST" }));
    return { status: res.status, body: await res.json() };
}

it.each([
    ["a member", {}],
    ["a sysadmin", { isSysadmin: true }],
    ["a board member", { isBoardMember: true }],
])("refuses %s who is not a lead of the household, submitting nothing", async (_who, roles) => {
    const { status, body } = await submitAs(roles);
    expect(status).toBe(403);
    expect(body).toEqual({ error: "Only a household lead can manage the membership application.", code: "not_lead" });
    expect(prisma.$transaction).not.toHaveBeenCalled();
});

it("control: a lead gets as far as the details still missing", async () => {
    const { status, body } = await submitAs({ isHouseholdLead: true });
    expect(status).toBe(400);
    expect(body.code).toBe("incomplete");
});
