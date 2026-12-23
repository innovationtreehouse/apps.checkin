const mockDb = {
    trustedAdultReview: { findMany: jest.fn() },
    $transaction: jest.fn(),
};
jest.mock("@/lib/prisma", () => ({ __esModule: true, get default() { return mockDb; } }));
jest.mock("@/lib/emailOutbox", () => ({ enqueueToList: jest.fn(), enqueueToHouseholdLeads: jest.fn(), deliverOutbox: jest.fn() }));
jest.mock("@/lib/logger", () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() } }));

import { deliverOutbox } from "@/lib/emailOutbox";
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

it("an expiry warning that throws is counted as failed, and the families after it are still warned", async () => {
    const now = new Date("2026-06-01T12:00:00Z");
    const expiring = (id: number) => ({ id, trustedAdultId: id, householdId: id, reviewBy: new Date("2026-06-11T12:00:00Z"), expiryWarningSentAt: null });
    mockDb.trustedAdultReview.findMany
        .mockResolvedValueOnce([{ trustedAdultId: 1 }, { trustedAdultId: 2 }])
        .mockResolvedValueOnce([expiring(1), expiring(2)])
        .mockResolvedValueOnce([]); // nothing has lapsed
    mockDb.$transaction.mockRejectedValueOnce(new Error("deadlock")).mockResolvedValueOnce([51]);

    expect(await runExpirySweep(now)).toEqual({ warned: 1, expired: 0, failed: 1 });
    expect(deliverOutbox).toHaveBeenLastCalledWith([51]);
});
