/**
 * @jest-environment node
 */
/**
 * The daily reversal pass reads every recorded membership payment, whatever the
 * application's step, and decides per step what a reversal on it means.
 */
import type { MirrorOrder } from "@/lib/shopifyRead/client";

type Row = { id: number; shopifyOrderId: string; orgMembershipId: number; status: string };

let deniedRows: Row[] = [];
let paidRows: Row[] = [];
const findProcesses = jest.fn(async (args: { where: Record<string, unknown> }) => ("AND" in args.where ? deniedRows : paidRows));
const ordersByLegacyIds = jest.fn();

jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        orgMembershipProcess: { findMany: (args: { where: Record<string, unknown> }) => findProcesses(args), findFirst: async () => ({ id: 1, status: "BLOCKED", paidAt: new Date() }) },
        programParticipant: { findMany: async () => [] },
        orgMembership: { findMany: async () => [{ id: 2, isVolunteerFamily: false }] },
        membershipYearVariant: { findMany: async () => [{ shopifyVariantId: "variant-membership", membershipYear: 2026 }] },
        boardSettings: { findUnique: async () => ({ orgMembershipYearBoundary: null, volunteerFamilyDiscountCode: null }) },
    },
}));
jest.mock("@/lib/membership/payment", () => ({ activateByProcessId: jest.fn() }));
jest.mock("@/lib/membership/refund", () => ({ recordDeniedStoreRefund: jest.fn(async () => true), recordBlockedStoreRefund: jest.fn(async () => true) }));
jest.mock("@/lib/shopifyRead/client", () => ({
    ordersByLegacyIds: (...a: unknown[]) => ordersByLegacyIds(...a),
    orderDisputeCounts: async () => new Map<string, number>(),
    incomeOrderLines: async () => [],
    orderLineVariantIds: async () => [],
}));
jest.mock("../reconcile/exceptions", () => ({ raisePaymentException: jest.fn(), recordReversal: jest.fn(), recordSettledPaymentException: jest.fn() }));

import { raisePaymentException, recordSettledPaymentException } from "../reconcile/exceptions";
import { recordBlockedStoreRefund, recordDeniedStoreRefund } from "@/lib/membership/refund";
import { raiseReversalByOrderId, reconcileReversals } from "../reconcile/reversals";

function refunded(financialStatus: "REFUNDED" | "PARTIALLY_REFUNDED" = "REFUNDED"): MirrorOrder {
    return {
        orderGid: "gid://shopify/Order/700",
        legacyId: "700",
        name: null,
        customerEmail: null,
        financialStatus,
        totalCents: 5000,
        subtotalCents: 5000,
        totalRefundedCents: financialStatus === "REFUNDED" ? 5000 : 1000,
        discountCents: 0,
        discountCodes: [],
        cancelledAt: null,
        processedAt: null,
        updatedAt: new Date(),
        lastSyncedAt: new Date(),
        noteAttributes: null,
    };
}

const row = (status: string): Row => ({ id: 1, shopifyOrderId: "700", orgMembershipId: 2, status });

beforeEach(() => {
    jest.clearAllMocks();
    deniedRows = [];
    paidRows = [];
    ordersByLegacyIds.mockResolvedValue([refunded()]);
});

it("selects on the recorded payment alone, so a refund already recorded (paidAt cleared) is never read", async () => {
    await reconcileReversals();
    const main = findProcesses.mock.calls.map(([a]) => a.where).find((w) => !("AND" in w));
    expect(main).toEqual({ shopifyOrderId: { not: null }, paidAt: { not: null } });
});

it.each([
    ["the agreement step", "PENDING_EXTERNAL_ACTION", undefined],
    ["the check review", "PENDING_BG_REVIEW", "CRITICAL"],
    ["check clearance", "PENDING_BG_CLEARANCE", "CRITICAL"],
    ["an active membership", "ACTIVE", undefined],
])("raises a lost refund on a paid application at %s", async (_label, status, severity) => {
    paidRows = [row(status)];
    await expect(reconcileReversals()).resolves.toBe(1);
    expect(raisePaymentException).toHaveBeenCalledTimes(1);
    expect(jest.mocked(raisePaymentException).mock.calls[0][0]).toBe("REFUND");
    expect(jest.mocked(raisePaymentException).mock.calls[0][1].severity).toBe(severity);
});

it("records a full refund on a BLOCKED application as expected, raising nothing", async () => {
    paidRows = [row("BLOCKED")];
    await expect(reconcileReversals()).resolves.toBe(0);
    expect(recordBlockedStoreRefund).toHaveBeenCalledWith(1, "700");
    expect(recordSettledPaymentException).toHaveBeenCalledWith("REFUND", expect.objectContaining({ processId: 1 }), expect.any(String));
    expect(raisePaymentException).not.toHaveBeenCalled();
});

it("raises a partial refund on a BLOCKED application", async () => {
    ordersByLegacyIds.mockResolvedValue([refunded("PARTIALLY_REFUNDED")]);
    paidRows = [row("BLOCKED")];
    await expect(reconcileReversals()).resolves.toBe(1);
    expect(recordBlockedStoreRefund).not.toHaveBeenCalled();
});

it("does not raise a denied household's refund twice", async () => {
    ordersByLegacyIds.mockResolvedValue([refunded("PARTIALLY_REFUNDED")]);
    deniedRows = [row("PENDING_EXTERNAL_ACTION")];
    paidRows = [row("PENDING_EXTERNAL_ACTION")];
    await expect(reconcileReversals()).resolves.toBe(1);
    expect(raisePaymentException).toHaveBeenCalledTimes(1);
});

it("leaves a denied household's recorded full refund to the denied pass", async () => {
    deniedRows = [row("PENDING_BG_REVIEW")];
    paidRows = [row("PENDING_BG_REVIEW")];
    await expect(reconcileReversals()).resolves.toBe(0);
    expect(recordDeniedStoreRefund).toHaveBeenCalledTimes(1);
    expect(recordSettledPaymentException).toHaveBeenCalledTimes(1);
    expect(raisePaymentException).not.toHaveBeenCalled();
});

it("records a webhook's full refund on a BLOCKED application as expected, raising nothing", async () => {
    jest.mocked(recordDeniedStoreRefund).mockResolvedValueOnce(false);
    await expect(raiseReversalByOrderId("700", "REFUND")).resolves.toBe(true);
    expect(recordBlockedStoreRefund).toHaveBeenCalledWith(1, "700");
    expect(recordSettledPaymentException).toHaveBeenCalledWith("REFUND", expect.objectContaining({ processId: 1 }), expect.any(String));
    expect(raisePaymentException).not.toHaveBeenCalled();
});
