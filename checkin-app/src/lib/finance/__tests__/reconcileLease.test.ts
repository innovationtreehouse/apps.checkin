/**
 * @jest-environment node
 */
/**
 * One reconcile pass at a time: a pass that finds the lease held scans nothing, and
 * only the lease holder moves the cursor, in the statement that frees the lease. The
 * cursor stays behind the mirror's clock, and before the order that stops the check.
 */
const createMany = jest.fn();
const updateMany = jest.fn();
const findUnique = jest.fn();
const ordersSyncedAfter = jest.fn();
const mirrorNow = jest.fn();
const forwardMembership = jest.fn();
const reconcileReversals = jest.fn();
const checkFailedRows = jest.fn();

jest.mock("@/lib/prisma", () => {
    const boardSettings = {
        createMany: (...a: unknown[]) => createMany(...a),
        updateMany: (...a: unknown[]) => updateMany(...a),
        findUnique: (...a: unknown[]) => findUnique(...a),
    };
    return {
        __esModule: true,
        default: { boardSettings, paymentException: { findMany: () => checkFailedRows() }, $transaction: (fn: (tx: unknown) => Promise<unknown>) => fn({ boardSettings }) },
    };
});
jest.mock("@/lib/shopifyRead/client", () => ({
    isConfigured: () => true,
    ordersSyncedAfter: (...a: unknown[]) => ordersSyncedAfter(...a),
    mirrorNow: () => mirrorNow(),
}));
jest.mock("../reconcile/exceptions", () => ({ raisePaymentException: jest.fn() }));
jest.mock("../reconcile/membership", () => ({ reconcileForwardMembership: (...a: unknown[]) => forwardMembership(...a) }));
jest.mock("../reconcile/program", () => ({ reconcileForwardProgram: jest.fn() }));
jest.mock("../reconcile/reversals", () => ({ reconcileReversals: (...a: unknown[]) => reconcileReversals(...a) }));

import { runReconcile } from "../reconcile";

const OLD = new Date("2026-11-20T00:00:00Z");
const NEW = new Date("2026-11-22T00:00:00Z");
const NOW = new Date("2026-11-24T12:00:00Z");
const minutesBeforeNow = (m: number) => new Date(NOW.getTime() - m * 60_000);
const synced = (n: number, lastSyncedAt: Date) => ({ orderGid: `gid://shopify/Order/${n}`, legacyId: String(n), lastSyncedAt });

/** The `data` of the statement that freed the lease. */
const released = () => updateMany.mock.calls[1][0];

beforeEach(() => {
    jest.clearAllMocks();
    findUnique.mockResolvedValue({ shopifyReconcileCursorAt: OLD, shopifyReconcileCursorGid: "gid://shopify/Order/0" });
    mirrorNow.mockResolvedValue(NOW);
    ordersSyncedAfter.mockResolvedValue([synced(1, NEW)]);
    reconcileReversals.mockResolvedValue(0);
    checkFailedRows.mockResolvedValue([]);
});

describe("runReconcile lease", () => {
    it("scans nothing when another pass holds the lease", async () => {
        updateMany.mockResolvedValueOnce({ count: 0 });

        expect(await runReconcile()).toEqual({ configured: true, ordersScanned: 0, reversalsRaised: 0, failed: 0, leaseHeld: true });
        expect(ordersSyncedAfter).not.toHaveBeenCalled();
        expect(updateMany).toHaveBeenCalledTimes(1);
    });

    it("takes a free or expired lease, then frees it with the new cursor", async () => {
        updateMany.mockResolvedValue({ count: 1 });

        expect(await runReconcile()).toEqual({ configured: true, ordersScanned: 1, reversalsRaised: 0, failed: 0 });
        const taken = updateMany.mock.calls[0][0];
        expect(taken.where.OR).toEqual([{ shopifyReconcileLeaseUntil: null }, { shopifyReconcileLeaseUntil: { lt: expect.any(Date) } }]);
        const token = taken.data.shopifyReconcileLeaseToken;
        expect(released()).toEqual({
            where: { id: 1, shopifyReconcileLeaseToken: token },
            data: {
                shopifyReconcileLeaseUntil: null,
                shopifyReconcileLeaseToken: null,
                shopifyReconcileCursorAt: NEW,
                shopifyReconcileCursorGid: "gid://shopify/Order/1",
            },
        });
    });

    it("creates a missing settings row before taking the lease on it", async () => {
        updateMany.mockResolvedValue({ count: 1 });

        await runReconcile();
        expect(createMany).toHaveBeenCalledWith({ data: [{ id: 1 }], skipDuplicates: true });
        expect(createMany.mock.invocationCallOrder[0]).toBeLessThan(updateMany.mock.invocationCallOrder[0]);
    });

    it("frees the lease without moving the cursor when the pass throws", async () => {
        updateMany.mockResolvedValue({ count: 1 });
        reconcileReversals.mockRejectedValue(new Error("mirror down"));

        await expect(runReconcile()).rejects.toThrow("mirror down");
        expect(released().data).toEqual({ shopifyReconcileLeaseUntil: null, shopifyReconcileLeaseToken: null });
    });

    it("returns the finished pass when freeing the lease fails", async () => {
        const consoleError = jest.spyOn(console, "error").mockImplementation(() => undefined);
        updateMany.mockResolvedValueOnce({ count: 1 }).mockRejectedValueOnce(new Error("db blip"));

        expect(await runReconcile()).toEqual({ configured: true, ordersScanned: 1, reversalsRaised: 0, failed: 0 });
        expect(consoleError).toHaveBeenCalledWith(expect.stringContaining("failed to free the lease"), expect.any(Error));
        consoleError.mockRestore();
    });

    it("reports the pass's own error when freeing the lease also fails", async () => {
        const consoleError = jest.spyOn(console, "error").mockImplementation(() => undefined);
        updateMany.mockResolvedValueOnce({ count: 1 }).mockRejectedValueOnce(new Error("db blip"));
        reconcileReversals.mockRejectedValue(new Error("mirror down"));

        await expect(runReconcile()).rejects.toThrow("mirror down");
        consoleError.mockRestore();
    });

    it("writes the caller's start record only when it takes the lease", async () => {
        const recordStart = jest.fn();
        updateMany.mockResolvedValueOnce({ count: 0 });
        await runReconcile(recordStart);
        expect(recordStart).not.toHaveBeenCalled();

        updateMany.mockResolvedValue({ count: 1 });
        await runReconcile(recordStart);
        expect(recordStart).toHaveBeenCalledTimes(1);
    });
});

describe("runReconcile cursor", () => {
    beforeEach(() => updateMany.mockResolvedValue({ count: 1 }));

    it("reads from the stored stamp and GID", async () => {
        await runReconcile();
        expect(ordersSyncedAfter).toHaveBeenCalledWith({ syncedAt: OLD, orderGid: "gid://shopify/Order/0" });
    });

    it("reads every order at a stamp written before the cursor held a GID", async () => {
        findUnique.mockResolvedValue({ shopifyReconcileCursorAt: OLD, shopifyReconcileCursorGid: null });
        await runReconcile();
        expect(ordersSyncedAfter).toHaveBeenCalledWith({ syncedAt: OLD, orderGid: "" });
    });

    it("reconciles an order synced moments ago but keeps the cursor behind it", async () => {
        ordersSyncedAfter.mockResolvedValue([synced(1, minutesBeforeNow(10)), synced(2, minutesBeforeNow(1))]);

        await runReconcile();
        expect(forwardMembership).toHaveBeenCalledTimes(2);
        expect(released().data).toMatchObject({ shopifyReconcileCursorAt: minutesBeforeNow(10), shopifyReconcileCursorGid: "gid://shopify/Order/1" });
    });

    it("moves the cursor past an order that failed while the check is under its limit", async () => {
        const at = minutesBeforeNow(30);
        ordersSyncedAfter.mockResolvedValue([synced(1, at), synced(2, at), synced(3, at)]);
        forwardMembership.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("boom"));
        const consoleError = jest.spyOn(console, "error").mockImplementation(() => undefined);

        expect((await runReconcile()).failed).toBe(1);
        expect(consoleError).toHaveBeenCalledWith(expect.stringContaining("forward pass failed for order 2"), expect.any(Error));
        consoleError.mockRestore();
        expect(forwardMembership).toHaveBeenCalledTimes(3);
        expect(released().data).toMatchObject({ shopifyReconcileCursorAt: at, shopifyReconcileCursorGid: "gid://shopify/Order/3" });
    });

    it("stops the cursor at the last order before the one that stops the check, even at the same stamp", async () => {
        const at = minutesBeforeNow(30);
        ordersSyncedAfter.mockResolvedValue([synced(1, at), synced(2, at), synced(3, at)]);
        forwardMembership.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("boom"));
        checkFailedRows.mockResolvedValue([{ shopifyOrderId: "old-1" }, { shopifyOrderId: "old-2" }]);
        const consoleError = jest.spyOn(console, "error").mockImplementation(() => undefined);

        expect((await runReconcile()).failed).toBe(1);
        consoleError.mockRestore();
        expect(forwardMembership).toHaveBeenCalledTimes(2);
        expect(released().data).toMatchObject({ shopifyReconcileCursorAt: at, shopifyReconcileCursorGid: "gid://shopify/Order/1" });
    });

    it("leaves the cursor when every order is too recent", async () => {
        ordersSyncedAfter.mockResolvedValue([synced(1, minutesBeforeNow(1))]);
        await runReconcile();
        expect(released().data).toEqual({ shopifyReconcileLeaseUntil: null, shopifyReconcileLeaseToken: null });
    });
});
