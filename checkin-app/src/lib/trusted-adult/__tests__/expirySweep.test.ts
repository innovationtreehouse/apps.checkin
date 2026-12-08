const mockDb = {
    trustedAdultReview: { findMany: jest.fn() },
    $transaction: jest.fn(),
};
jest.mock("@/lib/prisma", () => ({ __esModule: true, get default() { return mockDb; } }));
jest.mock("@/lib/emailOutbox", () => ({ enqueueToList: jest.fn(), enqueueToHouseholdLeads: jest.fn(), deliverOutbox: jest.fn() }));
jest.mock("@/lib/logger", () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() } }));

import { runExpirySweep } from "@/lib/trusted-adult/service";

const lapsedRow = (id: number) => ({ id, trustedAdultId: id, status: "APPROVED", householdId: 1, trustedAdult: { trustedAdultName: "Gran", household: { id: 1 } } });

it("a lapsed row that throws is counted as failed, and the rows after it still expire", async () => {
    mockDb.trustedAdultReview.findMany
        .mockResolvedValueOnce([]) // no approval inside the warning window
        .mockResolvedValueOnce([lapsedRow(1), lapsedRow(2)]);
    mockDb.$transaction.mockRejectedValueOnce(new Error("deadlock")).mockResolvedValueOnce({ emails: [] });

    expect(await runExpirySweep(new Date())).toEqual({ warned: 0, expired: 1, failed: 1 });
    expect(mockDb.$transaction).toHaveBeenCalledTimes(2);
});
