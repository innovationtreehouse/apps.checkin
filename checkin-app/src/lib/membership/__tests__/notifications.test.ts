import prisma from "@/lib/prisma";
import { openPaymentProblems } from "@/lib/membership/notifications";

jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: { paymentException: { count: jest.fn() } },
}));

const paymentCount = prisma.paymentException.count as jest.Mock;

beforeEach(() => {
    paymentCount.mockReset().mockResolvedValue(3);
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
