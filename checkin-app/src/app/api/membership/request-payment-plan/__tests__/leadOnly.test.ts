/**
 * @jest-environment node
 *
 * Only a lead of the application's household may file a membership scholarship or
 * payment-plan request; sysadmins, Board members and everyone else get 403.
 * The real handler() runs, so the registry's householdLeadOnly gate decides who is admitted.
 */
import type { NextRequest } from "next/server";
import prisma from "@/lib/prisma";
import { enqueueReviewTeam } from "@/lib/scholarshipEmails";
import { POST } from "../route";

let caller: { id: number; isSysadmin: boolean; isBoardMember: boolean };

jest.mock("@/lib/membership/paymentRows");
jest.mock("@/lib/auth", () => ({
    authenticateRequest: jest.fn(async () => ({ type: "session", user: caller })),
}));
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        person: { findUnique: jest.fn() },
        orgMembershipProcess: { findUnique: jest.fn(), updateMany: jest.fn() },
        boardSettings: { findUnique: jest.fn() },
        $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(jest.requireMock("@/lib/prisma").default)),
    },
}));
jest.mock("@/lib/scholarshipEmails", () => ({
    resolveScholarshipRecipients: jest.fn().mockResolvedValue([]), enqueueReviewTeam: jest.fn().mockResolvedValue([]), enqueueScholarshipAck: jest.fn().mockResolvedValue([]),
}));

const LEAD_ID = 2;

// Leadership as the database holds it; application 7 belongs to household 5.
const PEOPLE: Record<number, { householdId: number | null; isHouseholdLead: boolean }> = {
    [LEAD_ID]: { householdId: 5, isHouseholdLead: true },
    30: { householdId: 5, isHouseholdLead: false },
    31: { householdId: 5, isHouseholdLead: false },
    32: { householdId: null, isHouseholdLead: false },
    33: { householdId: 5, isHouseholdLead: false },
    34: { householdId: 9, isHouseholdLead: true },
};

const pending = {
    id: 7, status: "PENDING_PAYMENT", isPaymentPlanRequested: false, scholarshipRequestKind: null,
    orgMembership: { householdId: 5, household: { id: 5 } },
};

const post = (body: unknown = { processId: 7, kind: "SCHOLARSHIP" }) => (POST as unknown as (req: NextRequest) => Promise<Response>)(
    new Request("http://localhost/api/membership/request-payment-plan", {
        method: "POST",
        body: JSON.stringify(body),
    }) as unknown as NextRequest,
);

beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(prisma.person.findUnique).mockImplementation((async ({ where }: { where: { id: number } }) => PEOPLE[where.id] ?? null) as never);
    jest.mocked(prisma.orgMembershipProcess.findUnique).mockImplementation((async ({ where }: { where: { id: number } }) => (where.id === 7 ? pending : null)) as never);
    jest.mocked(prisma.orgMembershipProcess.updateMany).mockResolvedValue({ count: 1 });
    jest.mocked(prisma.boardSettings.findUnique).mockResolvedValue(null);
});

it("lets a lead of the application's household file the request", async () => {
    caller = { id: LEAD_ID, isSysadmin: false, isBoardMember: false };
    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(prisma.orgMembershipProcess.updateMany).toHaveBeenCalledTimes(1);
    expect(enqueueReviewTeam).toHaveBeenCalledTimes(1);
});

it.each([
    ["a sysadmin who is not a lead", { id: 30, isSysadmin: true, isBoardMember: false }],
    ["a Board member who is not a lead", { id: 31, isSysadmin: false, isBoardMember: true }],
    ["a sysadmin and Board member with no household", { id: 32, isSysadmin: true, isBoardMember: true }],
    ["a non-lead member of the household", { id: 33, isSysadmin: false, isBoardMember: false }],
    ["a lead of a different household", { id: 34, isSysadmin: false, isBoardMember: false }],
])("refuses %s with 403 and changes nothing", async (_label, who) => {
    caller = who;
    const res = await post();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Forbidden" });
    expect(prisma.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
    expect(enqueueReviewTeam).not.toHaveBeenCalled();
});

it.each([
    ["no processId", {}],
    ["an application that does not exist", { processId: 999 }],
])("refuses a lead naming %s with 403", async (_label, body) => {
    caller = { id: LEAD_ID, isSysadmin: false, isBoardMember: false };
    const res = await post(body);
    expect(res.status).toBe(403);
    expect(prisma.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
});
