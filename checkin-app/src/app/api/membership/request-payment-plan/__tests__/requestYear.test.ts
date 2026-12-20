/**
 * @jest-environment node
 *
 * A membership payment-plan request records the year its application is for.
 */
import type { NextRequest } from "next/server";
import prisma from "@/lib/prisma";
import { POST } from "../route";

jest.mock("@/lib/membership/paymentRows");
jest.mock("@/lib/auth", () => ({
    authenticateRequest: jest.fn(async () => ({ type: "session", user: { id: 2, isSysadmin: false, isBoardMember: false } })),
}));
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        // Person 2 leads household 5, the application's household, so the lead gate admits them.
        person: { findUnique: jest.fn(async () => ({ householdId: 5, isHouseholdLead: true })) },
        orgMembershipProcess: { findUnique: jest.fn(), updateMany: jest.fn() },
        $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(jest.requireMock("@/lib/prisma").default)),
    },
}));
jest.mock("@/lib/scholarshipEmails", () => ({
    resolveScholarshipRecipients: jest.fn().mockResolvedValue([]), enqueueReviewTeam: jest.fn().mockResolvedValue([]), enqueueScholarshipAck: jest.fn().mockResolvedValue([]),
}));

const process = {
    id: 7, kind: "INITIAL", status: "PENDING_PAYMENT", isPaymentPlanRequested: false,
    orgMembership: { householdId: 5, household: { householdMembers: [{ id: 2 }] } },
};

const post = () => (POST as unknown as (req: NextRequest) => Promise<Response>)(
    new Request("http://localhost/api/membership/request-payment-plan", {
        method: "POST",
        body: JSON.stringify({ processId: 7, kind: "PAYMENT_PLAN" }),
    }) as unknown as NextRequest,
);

beforeEach(() => {
    jest.mocked(prisma.orgMembershipProcess.findUnique).mockResolvedValue(process as never);
    jest.mocked(prisma.orgMembershipProcess.updateMany).mockResolvedValue({ count: 1 });
});
afterEach(() => jest.useRealTimers());

it("records the application's own year, not the year live when the family asks", async () => {
    jest.useFakeTimers({ now: new Date(Date.UTC(2027, 6, 5, 12)), doNotFake: ["nextTick", "queueMicrotask", "setImmediate", "setTimeout"] });
    jest.mocked(prisma.orgMembershipProcess.findUnique).mockResolvedValue({ ...process, membershipYear: 2026 } as never);

    expect((await post()).status).toBe(200);
    const { where, data } = jest.mocked(prisma.orgMembershipProcess.updateMany).mock.calls.at(-1)![0];
    expect(where).toMatchObject({ isPaymentPlanRequested: false });
    expect(data).toMatchObject({ isPaymentPlanRequested: true, paymentPlanYear: 2026 });
});
