/**
 * @jest-environment node
 *
 * Only a lead of the application's household may file a membership scholarship or
 * payment-plan request; sysadmins, Board members and everyone else get 403.
 */
import type { NextRequest } from "next/server";
import prisma from "@/lib/prisma";
import { notifyReviewTeam } from "@/lib/scholarshipEmails";
import { POST } from "../route";

let caller: { id: number; isSysadmin: boolean; isBoardMember: boolean };

jest.mock("@/lib/auth", () => ({
    withAuth: (_o: unknown, h: (req: unknown, auth: unknown) => unknown) =>
        (req: unknown) => h(req, { type: "session", user: caller }),
}));
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        orgMembershipProcess: { findUnique: jest.fn(), updateMany: jest.fn() },
        boardSettings: { findUnique: jest.fn() },
    },
}));
jest.mock("@/lib/scholarshipEmails", () => ({
    resolveScholarshipRecipients: jest.fn().mockResolvedValue([]), notifyReviewTeam: jest.fn(), sendScholarshipAck: jest.fn(),
}));

const LEAD_ID = 2;
const pending = {
    id: 7, status: "PENDING_PAYMENT", isPaymentPlanRequested: false, scholarshipRequestKind: null,
    orgMembership: { householdId: 5, household: { householdMembers: [{ id: LEAD_ID }] } },
};

const post = () => (POST as unknown as (req: NextRequest) => Promise<Response>)(
    new Request("http://localhost/api/membership/request-payment-plan", {
        method: "POST",
        body: JSON.stringify({ processId: 7, kind: "SCHOLARSHIP" }),
    }) as unknown as NextRequest,
);

beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(prisma.orgMembershipProcess.findUnique).mockResolvedValue(pending as never);
    jest.mocked(prisma.orgMembershipProcess.updateMany).mockResolvedValue({ count: 1 });
    jest.mocked(prisma.boardSettings.findUnique).mockResolvedValue(null);
});

it("lets a lead of the application's household file the request", async () => {
    caller = { id: LEAD_ID, isSysadmin: false, isBoardMember: false };
    const res = await post();
    expect(res.status).toBe(200);
    expect(prisma.orgMembershipProcess.updateMany).toHaveBeenCalledTimes(1);
    expect(notifyReviewTeam).toHaveBeenCalledTimes(1);
});

// The household's lead list holds only LEAD_ID, so every caller below is not a lead of it,
// whether they belong to the household, lead another one, or hold an admin role.
it.each([
    ["a sysadmin who is not a lead", { id: 30, isSysadmin: true, isBoardMember: false }],
    ["a Board member who is not a lead", { id: 31, isSysadmin: false, isBoardMember: true }],
    ["a sysadmin and Board member who is not a lead", { id: 32, isSysadmin: true, isBoardMember: true }],
    ["a non-lead member of the household", { id: 33, isSysadmin: false, isBoardMember: false }],
    ["a lead of a different household", { id: 34, isSysadmin: false, isBoardMember: false }],
])("refuses %s with 403 and changes nothing", async (_label, who) => {
    caller = who;
    const res = await post();
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("Forbidden: Only a household lead can ask for a scholarship or payment plan");
    expect(prisma.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
    expect(notifyReviewTeam).not.toHaveBeenCalled();
});
