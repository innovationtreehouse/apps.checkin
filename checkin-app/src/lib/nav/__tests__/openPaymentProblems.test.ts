import prisma from "@/lib/prisma";
import { openPaymentProblems } from "@/lib/nav/todoCounts";

jest.mock("@/lib/prisma", () => ({ __esModule: true, default: { paymentException: { count: jest.fn() } } }));

const count = prisma.paymentException.count as jest.Mock;

describe("openPaymentProblems", () => {
    beforeEach(() => {
        count.mockReset();
        count.mockResolvedValue(3);
    });

    it("counts open and acknowledged problems for a Board member", async () => {
        await expect(openPaymentProblems({ isBoardMember: true })).resolves.toBe(3);
        expect(count).toHaveBeenCalledWith({ where: { status: { in: ["OPEN", "ACKNOWLEDGED"] } } });
    });

    it("gives a finance reader off the Board 0 without querying", async () => {
        await expect(openPaymentProblems({ isBoardMember: false })).resolves.toBe(0);
        expect(count).not.toHaveBeenCalled();
    });
});
