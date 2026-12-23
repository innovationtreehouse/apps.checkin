/**
 * @jest-environment node
 *
 * A repeat membership payment-plan request with a new kind corrects the stored kind
 * and re-notifies the review team; any other repeat changes nothing. Each email is written in
 * the transaction that records the request and sent after it commits.
 */
import type { NextRequest } from "next/server";
import prisma from "@/lib/prisma";
import { enqueueReviewTeam, enqueueScholarshipAck } from "@/lib/scholarshipEmails";
import { deliverOutbox } from "@/lib/emailOutbox";
import { logBackendError } from "@/lib/logger";
import { POST } from "../route";

jest.mock("@/lib/membership/paymentRows");
jest.mock("@/lib/logger", () => ({ ...jest.requireActual("@/lib/logger"), logBackendError: jest.fn() }));
jest.mock("@/lib/auth", () => ({
    authenticateRequest: jest.fn(async () => ({ type: "session", user: { id: 2, isSysadmin: false, isBoardMember: false } })),
}));
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        // Person 2 leads household 5, the application's household, so the lead gate admits them.
        person: { findUnique: jest.fn(async () => ({ householdId: 5, isHouseholdLead: true })) },
        orgMembershipProcess: { findUnique: jest.fn(), updateMany: jest.fn() },
        boardSettings: { findUnique: jest.fn() },
        $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(jest.requireMock("@/lib/prisma").default)),
    },
}));
jest.mock("@/lib/scholarshipEmails", () => ({
    resolveScholarshipRecipients: jest.fn().mockResolvedValue([]), enqueueReviewTeam: jest.fn().mockResolvedValue([]), enqueueScholarshipAck: jest.fn().mockResolvedValue([]),
}));

jest.mock("@/lib/emailOutbox", () => ({ ...jest.requireActual("@/lib/emailOutbox"), deliverOutbox: jest.fn() }));

const requested = (scholarshipRequestKind: string | null) => ({
    id: 7, status: "PENDING_PAYMENT", isPaymentPlanRequested: true, scholarshipRequestKind,
    zohoRecordId: "internal-zoho-id",
    orgMembership: { householdId: 5, household: { householdMembers: [{ id: 2 }] } },
});

const post = (body: Record<string, unknown>) => (POST as unknown as (req: NextRequest) => Promise<Response>)(
    new Request("http://localhost/api/membership/request-payment-plan", {
        method: "POST",
        body: JSON.stringify({ processId: 7, ...body }),
    }) as unknown as NextRequest,
);

beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(prisma.orgMembershipProcess.updateMany).mockResolvedValue({ count: 1 });
});

it.each([
    ["a different kind", "PAYMENT_PLAN"],
    ["a kind where none was recorded", null],
])("a repeat with %s updates the kind and notifies the review team once", async (_label, stored) => {
    jest.mocked(prisma.orgMembershipProcess.findUnique).mockResolvedValue(requested(stored) as never);

    const res = await post({ kind: "SCHOLARSHIP" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });

    expect(prisma.orgMembershipProcess.updateMany).toHaveBeenCalledTimes(1);
    const { where, data } = jest.mocked(prisma.orgMembershipProcess.updateMany).mock.calls[0][0];
    expect(where).toMatchObject({ id: 7, status: "PENDING_PAYMENT", isPaymentPlanRequested: true, scholarshipRequestKind: stored });
    expect(data).toEqual({ scholarshipRequestKind: "SCHOLARSHIP" });

    expect(enqueueReviewTeam).toHaveBeenCalledTimes(1);
    expect(jest.mocked(enqueueReviewTeam).mock.calls[0][1]).toBe("scholarship.membershipReview");
    expect(jest.mocked(enqueueReviewTeam).mock.calls[0][2]).toMatchObject({ householdId: "5", requestKind: "Scholarship" });
    expect(enqueueScholarshipAck).not.toHaveBeenCalled();
});

it.each([
    ["the same kind", { kind: "PAYMENT_PLAN" }],
    ["no kind", {}],
    ["a null kind", { kind: null }],
])("a repeat with %s writes nothing and sends nothing", async (_label, body) => {
    jest.mocked(prisma.orgMembershipProcess.findUnique).mockResolvedValue(requested("PAYMENT_PLAN") as never);

    const res = await post(body);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(prisma.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
    expect(enqueueReviewTeam).not.toHaveBeenCalled();
    expect(enqueueScholarshipAck).not.toHaveBeenCalled();
});

it("the losing half of two concurrent corrections sends nothing", async () => {
    jest.mocked(prisma.orgMembershipProcess.findUnique).mockResolvedValue(requested("PAYMENT_PLAN") as never);
    jest.mocked(prisma.orgMembershipProcess.updateMany).mockResolvedValue({ count: 0 });

    const res = await post({ kind: "UNSURE" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });

    expect(prisma.orgMembershipProcess.updateMany).toHaveBeenCalledTimes(1);
    const { where, data } = jest.mocked(prisma.orgMembershipProcess.updateMany).mock.calls[0][0];
    expect(where).toMatchObject({ id: 7, status: "PENDING_PAYMENT", isPaymentPlanRequested: true, scholarshipRequestKind: "PAYMENT_PLAN" });
    expect(data).toEqual({ scholarshipRequestKind: "UNSURE" });
    expect(enqueueReviewTeam).not.toHaveBeenCalled();
    expect(enqueueScholarshipAck).not.toHaveBeenCalled();
});

describe("the request's emails go through the outbox", () => {
    const fresh = { ...requested(null), isPaymentPlanRequested: false };

    it("a correction writes the review-team email in its transaction and sends it after the commit", async () => {
        jest.mocked(prisma.orgMembershipProcess.findUnique).mockResolvedValue(requested("PAYMENT_PLAN") as never);
        jest.mocked(enqueueReviewTeam).mockResolvedValueOnce([9]);

        expect((await post({ kind: "SCHOLARSHIP" })).status).toBe(200);

        expect(jest.mocked(enqueueReviewTeam).mock.calls[0][0]).toBe(prisma);
        expect(deliverOutbox).toHaveBeenCalledWith([9]);
        expect(jest.mocked(deliverOutbox).mock.invocationCallOrder[0]).toBeGreaterThan(jest.mocked(prisma.$transaction).mock.invocationCallOrder[0]);
    });

    it("a fresh request writes the review-team email and the acknowledgement with the flip", async () => {
        jest.mocked(prisma.orgMembershipProcess.findUnique).mockResolvedValue(fresh as never);
        jest.mocked(prisma.boardSettings.findUnique).mockResolvedValue(null);
        jest.mocked(enqueueReviewTeam).mockResolvedValueOnce([9]);
        jest.mocked(enqueueScholarshipAck).mockResolvedValueOnce([10, 11]);

        expect((await post({ kind: "SCHOLARSHIP" })).status).toBe(200);

        expect(jest.mocked(enqueueScholarshipAck).mock.calls[0].slice(0, 3)).toEqual([prisma, [], "scholarship.ackMembership"]);
        expect(deliverOutbox).toHaveBeenCalledWith([9, 10, 11]);
    });

    it("sends nothing when the request's transaction rolls back", async () => {
        jest.mocked(prisma.orgMembershipProcess.findUnique).mockResolvedValue(fresh as never);
        jest.mocked(prisma.boardSettings.findUnique).mockResolvedValue(null);
        jest.mocked(prisma.$transaction).mockRejectedValueOnce(new Error("commit failed"));
        const logged = jest.spyOn(console, "error").mockImplementation(() => {});

        expect((await post({ kind: "SCHOLARSHIP" })).status).toBe(500);
        expect(deliverOutbox).not.toHaveBeenCalled();
        expect(logged).toHaveBeenCalledWith("Membership payment plan request error:", expect.any(Error));
        logged.mockRestore();
        expect(logBackendError).toHaveBeenCalledWith(new Error("commit failed"), "POST /api/membership/request-payment-plan");
    });
});
