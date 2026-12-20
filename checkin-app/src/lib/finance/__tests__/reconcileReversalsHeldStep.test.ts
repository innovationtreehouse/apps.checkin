/**
 * @jest-environment node
 */
/**
 * A denied household's store refund on an application whose held step can't be read
 * fails that row only: it is raised for the Board and the pass goes on to the rest.
 */
import type { MirrorOrder } from "@/lib/shopifyRead/client";
import { ReviewError } from "@/lib/membership/review";

const findProcesses = jest.fn();
const findProcess = jest.fn();
const ordersByLegacyIds = jest.fn();
const recordDenied = jest.fn();

jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        orgMembershipProcess: { findMany: (...a: unknown[]) => findProcesses(...a), findFirst: (...a: unknown[]) => findProcess(...a) },
        programParticipant: { findMany: async () => [] },
        orgMembership: { findMany: async () => [] },
        membershipYearVariant: { findMany: async () => [] },
        boardSettings: { findUnique: async () => null },
    },
}));
jest.mock("@/lib/logger", () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() } }));
jest.mock("@/lib/membership/payment", () => ({ activateByProcessId: jest.fn() }));
jest.mock("@/lib/membership/refund", () => ({
    recordDeniedStoreRefund: (...a: unknown[]) => recordDenied(...a),
    recordBlockedStoreRefund: async () => false,
}));
jest.mock("@/lib/shopifyRead/client", () => ({
    ordersByLegacyIds: (...a: unknown[]) => ordersByLegacyIds(...a),
    orderDisputeCounts: async () => new Map<string, number>(),
    incomeOrderLines: async () => [],
    orderLineVariantIds: async () => [],
}));
jest.mock("../reconcile/exceptions", () => ({ raisePaymentException: jest.fn(), recordReversal: jest.fn(), recordSettledPaymentException: jest.fn() }));

import { logger } from "@/lib/logger";
import { raisePaymentException, recordReversal, recordSettledPaymentException } from "../reconcile/exceptions";
import { HELD_STEP_UNKNOWN_REASON, raiseReversalByOrderId, reconcileReversals } from "../reconcile/reversals";

/** Whether the reversal-ledger row for `order` was written before the refund was tried. */
function ledgerWrittenBeforeRefund(order: string): boolean {
    const ledger = jest.mocked(recordReversal).mock.calls.findIndex(([o]) => o === order);
    const attempt = recordDenied.mock.calls.findIndex(([, o]) => o === order);
    return ledger >= 0 && attempt >= 0
        && jest.mocked(recordReversal).mock.invocationCallOrder[ledger] < recordDenied.mock.invocationCallOrder[attempt];
}

function refunded(legacyId: string): MirrorOrder {
    return {
        orderGid: `gid://shopify/Order/${legacyId}`,
        legacyId,
        name: null,
        customerEmail: null,
        financialStatus: "REFUNDED",
        totalCents: 5000,
        subtotalCents: 5000,
        totalRefundedCents: 5000,
        discountCents: 0,
        discountCodes: [],
        cancelledAt: null,
        processedAt: null,
        updatedAt: new Date(),
        lastSyncedAt: new Date(),
        noteAttributes: null,
    };
}

beforeEach(() => {
    jest.clearAllMocks();
    findProcesses
        .mockResolvedValueOnce([
            { id: 1, shopifyOrderId: "701", status: "PENDING_REFUND" },
            { id: 2, shopifyOrderId: "702", status: "PENDING_BG_CLEARANCE" },
        ])
        .mockResolvedValueOnce([]);
    ordersByLegacyIds.mockResolvedValue([refunded("701"), refunded("702")]);
    recordDenied.mockImplementation(async (processId: number) => {
        if (processId === 1) throw new ReviewError("held_step_unknown", "held step unknown");
        return true;
    });
});

it("raises the unreadable row for the Board and still records the other row's refund", async () => {
    await expect(reconcileReversals()).resolves.toBe(1);
    expect(raisePaymentException).toHaveBeenCalledTimes(1);
    expect(raisePaymentException).toHaveBeenCalledWith("REFUND", expect.objectContaining({
        shopifyOrderId: "701", processId: 1, reason: HELD_STEP_UNKNOWN_REASON, severity: "CRITICAL",
    }));
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("process 1"));
    expect(ledgerWrittenBeforeRefund("701")).toBe(true);
    expect(recordDenied).toHaveBeenCalledWith(2, "702");
    expect(recordSettledPaymentException).toHaveBeenCalledTimes(1);
    expect(recordSettledPaymentException).toHaveBeenCalledWith("REFUND", expect.objectContaining({ processId: 2 }), expect.any(String));
});

it("still lets any other failure stop the pass", async () => {
    recordDenied.mockRejectedValueOnce(new Error("database down"));
    await expect(reconcileReversals()).rejects.toThrow("database down");
});

it("on the refund webhook, still writes the reversal ledger row, then raises the refund instead of recording it", async () => {
    findProcess.mockResolvedValue({ id: 1, status: "PENDING_REFUND", paidAt: new Date() });
    ordersByLegacyIds.mockResolvedValue([refunded("701")]);
    await expect(raiseReversalByOrderId("701", "REFUND")).resolves.toBe(true);
    expect(recordReversal).toHaveBeenCalledWith("701", "REFUND");
    expect(ledgerWrittenBeforeRefund("701")).toBe(true);
    expect(recordSettledPaymentException).not.toHaveBeenCalled();
    expect(raisePaymentException).toHaveBeenCalledWith("REFUND", expect.objectContaining({ shopifyOrderId: "701", processId: 1, severity: "CRITICAL" }));
});
