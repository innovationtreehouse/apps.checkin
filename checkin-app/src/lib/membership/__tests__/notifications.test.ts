import prisma from "@/lib/prisma";
import { getMembershipNotifications, openPaymentProblems } from "@/lib/membership/notifications";

jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: { paymentException: { count: jest.fn() }, orgMembershipProcess: { count: jest.fn() } },
}));
jest.mock("@/lib/membership/review", () => ({
    canReviewBackgroundChecks: jest.fn().mockReturnValue(false),
    eligibleReviewProcessIds: jest.fn(),
}));

const paymentCount = prisma.paymentException.count as jest.Mock;
const blockedCount = prisma.orgMembershipProcess.count as jest.Mock;

beforeEach(() => {
    paymentCount.mockReset().mockResolvedValue(3);
    blockedCount.mockReset().mockResolvedValue(2);
});

describe("openPaymentProblems", () => {
    it("counts open and acknowledged problems for a Board member", async () => {
        await expect(openPaymentProblems({ isBoardMember: true })).resolves.toBe(3);
        expect(paymentCount).toHaveBeenCalledWith({ where: { status: { in: ["OPEN", "ACKNOWLEDGED"] } } });
    });

    it("gives a finance sysadmin off the Board 0 without querying", async () => {
        const financeSysadmin = { isBoardMember: false, isFinance: true, isSysadmin: true };
        await expect(openPaymentProblems(financeSysadmin)).resolves.toBe(0);
        expect(paymentCount).not.toHaveBeenCalled();
    });
});

describe("getMembershipNotifications", () => {
    it("gives a Board member the payment-problems count", async () => {
        await expect(getMembershipNotifications({ id: 1, isBoardMember: true })).resolves.toEqual({
            pendingReviews: 0,
            blocked: 2,
            openPaymentExceptions: 3,
        });
    });

    it("gives a sysadmin off the Board 0 payment problems but still the blocked count", async () => {
        await expect(getMembershipNotifications({ id: 1, isSysadmin: true })).resolves.toEqual({
            pendingReviews: 0,
            blocked: 2,
            openPaymentExceptions: 0,
        });
        expect(paymentCount).not.toHaveBeenCalled();
    });
});
