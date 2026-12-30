/** The receive-queue routes: which lines show, and what receiving or cancelling one does to stock. Real Postgres; describeDb skips without one. */
import { beforeEach, expect, it } from "vitest";
import { buildProvisionalGtin13 } from "@checkin/gtin";
import type { InventoryRouteCtx } from "../../contract";
import { db } from "../../lib/db/index";
import { fulfill, list, remove } from "../../routes/receiveQueue";
import { configureLocalInventory, openBackordersByReceipt } from "../../runtime";
import { describeDb } from "../helpers/db";
import { TEST_ORG_ID, TEST_ORG_ID_2 } from "../helpers/seed";
import { setupIntegrationDb } from "../helpers/setup";

setupIntegrationDb();

const MANAGER = { id: 7, name: "Morgan Manager" };
const GTIN = "0000000000017";
const PROVISIONAL = buildProvisionalGtin13(42);
const RECEIPT = "r-1";

const ctx = (body: object = {}, id?: number): InventoryRouteCtx => ({
  req: new Request("http://test/api/inventory/receive-queue", { method: "POST", body: JSON.stringify(body) }),
  params: id === undefined ? {} : { id: String(id) },
});
const read = (search = ""): InventoryRouteCtx => ({ req: new Request(`http://test/api/inventory/receive-queue?${search}`), params: {} });

let lineItemId = 0;
const addLine = (gtin13: string, extra: { orgId?: string; fulfilledAt?: Date; queuedAt?: Date; quantity?: number; conversionFactor?: number; receiptQuantity?: number; receiptFactor?: number; stockCount?: number } = {}) =>
  db.receiveQueue.create({
    data: { orgId: TEST_ORG_ID, gtin13, quantity: 2, conversionFactor: 12, receiptId: RECEIPT, lineItemId: ++lineItemId, ...extra },
  });
const stock = async (gtin13: string) => (await db.orgItem.findFirst({ where: { orgId: TEST_ORG_ID, gtin13 } }))?.existingQuantity ?? null;

describeDb("receive-queue routes", () => {
  beforeEach(() => {
    configureLocalInventory({
      auth: { getPrincipal: async () => MANAGER },
      org: async () => ({ id: TEST_ORG_ID, name: "Org One" }),
    });
  });

  it("lists this org's open lines, longest waiting first, with their provisional parts' names", async () => {
    await db.inventoryProvisionalItem.create({ data: { orgId: TEST_ORG_ID, provisionalGtin13: PROVISIONAL, name: "Widget", usageBehavior: "Unknown" } });
    const newer = await addLine(GTIN, { queuedAt: new Date("2026-02-01") });
    const older = await addLine(PROVISIONAL, { queuedAt: new Date("2026-01-01") });
    const done = await addLine(GTIN, { queuedAt: new Date("2026-03-01"), fulfilledAt: new Date() });
    await addLine(GTIN, { orgId: TEST_ORG_ID_2 });
    const ids = (bag: Record<string, unknown>) => (bag.ReceiveQueue as { id: number }[]).map((l) => l.id);

    const open = await list(read());
    expect(ids(open)).toEqual([older.id, newer.id]);
    expect(open.InventoryProvisionalItem).toEqual([{ provisionalGtin13: PROVISIONAL, name: "Widget", status: "pending" }]);
    expect(ids(await list(read("includeFulfilled=true")))).toEqual([older.id, newer.id, done.id]);
  });

  it("receiving a line adds its units to stock once and closes the backorder", async () => {
    const { id } = await addLine(GTIN);
    expect(await openBackordersByReceipt(TEST_ORG_ID, [RECEIPT])).toEqual(new Map([[RECEIPT, 1]]));

    expect(await fulfill(ctx({}, id))).toMatchObject({ ReceiveQueue: { id, fulfilledAt: expect.any(Date) } });
    await expect(fulfill(ctx({}, id))).rejects.toMatchObject({ status: 409, message: "Receive queue item was already fulfilled" });

    expect(await stock(GTIN)).toBe(24);
    expect(await db.inventoryLog.findMany()).toMatchObject([
      { userId: MANAGER.id, changeType: "received", receiptId: RECEIPT, valueBefore: "0", valueAfter: "24", rawQuantity: 2, conversionFactor: 12 },
    ]);
    expect(await openBackordersByReceipt(TEST_ORG_ID, [RECEIPT])).toEqual(new Map());
  });

  it("cancelling a line records who and why, and adds no stock", async () => {
    const { id } = await addLine(GTIN);
    await remove(ctx({ reason: " Discontinued " }, id));
    expect(await db.receiveQueue.findUnique({ where: { id } })).toMatchObject({
      cancelledAt: expect.any(Date), cancelledBy: MANAGER.id, cancelledByUsername: MANAGER.name, cancelReason: "Discontinued", fulfilledAt: null,
    });
    await expect(fulfill(ctx({}, id))).rejects.toMatchObject({ status: 409, message: "Receive queue item was cancelled" });
    expect(await stock(GTIN)).toBeNull();
  });

  it.each([
    ["a part-unit line", { quantity: 90, receiptFactor: 36 }, { conversionFactor: 36, stockCount: null }],
    ["a counted line", { quantity: 8, receiptFactor: 3, stockCount: 8 }, { conversionFactor: 3, stockCount: 8 }],
  ])("receiving or cancelling %s logs the receipt's figures, and receiving adds its units", async (_what, queued, logged) => {
    const line = { ...queued, conversionFactor: 1, receiptQuantity: 2.5 };
    await fulfill(ctx({}, (await addLine(GTIN, line)).id));
    expect(await stock(GTIN)).toBe(queued.quantity);
    await remove(ctx({ reason: "Discontinued" }, (await addLine(GTIN, line)).id));
    expect(await stock(GTIN)).toBe(queued.quantity);
    const figures = { ...logged, rawQuantity: null, receiptQuantity: 2.5 };
    expect(await db.inventoryLog.findMany({ where: { gtin13: GTIN }, orderBy: { id: "asc" } })).toMatchObject([
      { changeType: "received", valueAfter: String(queued.quantity), ...figures },
      { fieldChanged: "receiveQueue", valueBefore: "2.5", ...figures },
    ]);
  });

  it("refuses cancelling without a reason and keeps the line open", async () => {
    const { id } = await addLine(GTIN);
    await expect(remove(ctx({}, id))).rejects.toMatchObject({ status: 400 });
    await expect(remove(ctx({ reason: "  " }, id))).rejects.toMatchObject({ status: 400, message: "reason is required" });
    expect(await db.receiveQueue.findUnique({ where: { id } })).toMatchObject({ cancelledAt: null });
  });

  it("answers 404 for another org's line and leaves it open", async () => {
    const { id } = await addLine(GTIN, { orgId: TEST_ORG_ID_2 });
    await expect(fulfill(ctx({}, id))).rejects.toMatchObject({ status: 404 });
    await expect(remove(ctx({ reason: "Discontinued" }, id))).rejects.toMatchObject({ status: 404 });
    expect(await db.receiveQueue.findUnique({ where: { id } })).toMatchObject({ fulfilledAt: null, cancelledAt: null });
  });
});
