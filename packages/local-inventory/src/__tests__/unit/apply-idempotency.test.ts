/**
 * Apply is idempotent per source (`receipt:<id>` / `donation:<id>`, unique per org), guarded by
 * ReceivedInventoryDelta in the same transaction as the stock change. Real Postgres; describeDb
 * skips without one.
 */
import { buildProvisionalGtin13, formatGtinDisplay } from "@checkin/gtin";
import { backendPid, waitersBehind } from "@checkin/pg-test-harness";
import { expect, it, vi } from "vitest";
import { describeDb } from "../helpers/db";
import { db } from "../../lib/db/index";
import { createInventoryRepository } from "../../lib/repositories/inventoryRepository";
import { createProvisionalItemRepository } from "../../lib/repositories/provisionalItemRepository";
import { createProvisionalResolutionRepository } from "../../lib/repositories/provisionalResolutionRepository";
import { createProvisionalItemService, type ProvisionalItemService } from "../../lib/services/provisionalItemService";
import { createReceiptService } from "../../lib/services/receiptService";
import { setupIntegrationDb } from "../helpers/setup";
import { TEST_ORG_ID, TEST_ORG_ID_2 } from "../helpers/seed";

setupIntegrationDb();

function makeReceiptService(overrides: Partial<ProvisionalItemService> = {}) {
  const inventoryRepo = createInventoryRepository(db);
  const provisionalRepo = createProvisionalItemRepository(db);
  return createReceiptService({
    provisionalItemService: {
      ...createProvisionalItemService({
        provisionalRepo,
        resolutionRepo: createProvisionalResolutionRepository(db),
        inventoryRepo,
        db,
      }),
      ...overrides,
    },
    inventoryRepo,
    db,
  });
}

const GTIN = "0000000000017";
const PROV = buildProvisionalGtin13(1);

async function qty(orgId: string, gtin13 = GTIN) {
  return (await db.orgItem.findFirst({ where: { orgId, gtin13 } }))?.existingQuantity ?? 0;
}

describeDb("apply idempotency", () => {
  it("a replayed receipt changes nothing and returns the earlier result", async () => {
    const svc = makeReceiptService();
    const lines = [
      { gtin13: GTIN, quantityDelta: 3 },
      { gtin13: "0000000000024", quantityDelta: 2, isDelayed: true, lineItemId: 7 },
    ];

    const first = await svc.applyReceipt(TEST_ORG_ID, "r-1", "Costco", lines);
    const again = await svc.applyReceipt(TEST_ORG_ID, "r-1", "Costco", lines);

    expect(first).toMatchObject({ success: true, replayed: false, updatedItems: [{ gtin13: GTIN, newQuantity: 3 }] });
    expect(again).toEqual({ ...first, replayed: true });
    expect(await qty(TEST_ORG_ID)).toBe(3);
    expect(await db.receiveQueue.count()).toBe(1);
    expect(await db.inventoryLog.count({ where: { gtin13: GTIN } })).toBe(1);
    const guard = await db.receivedInventoryDelta.findMany();
    expect(guard).toEqual([
      expect.objectContaining({ orgId: TEST_ORG_ID, sourceKey: "receipt:r-1", receiptId: "r-1", status: "applied" }),
    ]);
  });

  it("a replay with a different payload after an applied apply is a 409 and changes nothing", async () => {
    const svc = makeReceiptService();
    await svc.applyReceipt(TEST_ORG_ID, "r-1", "Costco", [{ gtin13: GTIN, quantityDelta: 3 }]);

    await expect(
      svc.applyReceipt(TEST_ORG_ID, "r-1", "Costco", [{ gtin13: GTIN, quantityDelta: 4 }]),
    ).rejects.toMatchObject({ status: 409 });
    expect(await qty(TEST_ORG_ID)).toBe(3);
    expect(await db.receivedInventoryDelta.findFirst()).toMatchObject({ status: "applied", failureReason: null });

    // Spelling out a default is the same payload, not a different one.
    const same = await svc.applyReceipt(TEST_ORG_ID, "r-1", "Costco", [
      { gtin13: GTIN, quantityDelta: 3, conversionFactor: 1, isDelayed: false },
    ]);
    expect(same.replayed).toBe(true);
  });

  it("a replayed donation changes nothing; a receipt with the same id is a different source", async () => {
    const svc = makeReceiptService();
    const lines = [{ gtin13: GTIN, quantityDelta: 4 }];

    await svc.applyDonation(TEST_ORG_ID, "42", lines);
    const again = await svc.applyDonation(TEST_ORG_ID, "42", lines);
    await svc.applyReceipt(TEST_ORG_ID, "42", undefined, lines);

    expect(again.replayed).toBe(true);
    expect(await qty(TEST_ORG_ID)).toBe(8);
    const keys = (await db.receivedInventoryDelta.findMany({ orderBy: { id: "asc" } })).map((r) => r.sourceKey);
    expect(keys).toEqual(["donation:42", "receipt:42"]);
  });

  it("the key is unique per org, not globally", async () => {
    const svc = makeReceiptService();
    await svc.applyReceipt(TEST_ORG_ID, "r-1", undefined, [{ gtin13: GTIN, quantityDelta: 1 }]);
    await svc.applyReceipt(TEST_ORG_ID_2, "r-1", undefined, [{ gtin13: GTIN, quantityDelta: 1 }]);
    expect(await qty(TEST_ORG_ID)).toBe(1);
    expect(await qty(TEST_ORG_ID_2)).toBe(1);
  });

  it("a concurrent duplicate is a replay, not a second add", async () => {
    const svc = makeReceiptService();
    const lines = [{ gtin13: GTIN, quantityDelta: 5 }];
    const results = await Promise.all([
      svc.applyReceipt(TEST_ORG_ID, "r-2", undefined, lines),
      svc.applyReceipt(TEST_ORG_ID, "r-2", undefined, lines),
    ]);
    expect(results.map((r) => r.replayed).sort()).toEqual([false, true]);
    expect(await qty(TEST_ORG_ID)).toBe(5);
  });

  it("a failed apply rolls back, records the failure, and a retry applies once", async () => {
    const svc = makeReceiptService();
    // 3e9 overflows the INTEGER quantity column, failing the second line after the first wrote.
    const bad = [{ gtin13: GTIN, quantityDelta: 2 }, { gtin13: "0000000000024", quantityDelta: 3_000_000_000 }];
    await expect(svc.applyReceipt(TEST_ORG_ID, "r-3", undefined, bad)).rejects.toThrow();
    expect(await qty(TEST_ORG_ID)).toBe(0);
    expect(await db.receivedInventoryDelta.findFirst()).toMatchObject({ sourceKey: "receipt:r-3", status: "failed" });
    expect((await db.receivedInventoryDelta.findFirst())?.failureReason).toBeTruthy();

    const retry = await svc.applyReceipt(TEST_ORG_ID, "r-3", undefined, [{ gtin13: GTIN, quantityDelta: 2 }]);
    await svc.applyReceipt(TEST_ORG_ID, "r-3", undefined, [{ gtin13: GTIN, quantityDelta: 2 }]);
    expect(retry.replayed).toBe(false);
    expect(await qty(TEST_ORG_ID)).toBe(2);
    expect(await db.receivedInventoryDelta.findMany()).toEqual([
      expect.objectContaining({ sourceKey: "receipt:r-3", status: "applied", failureReason: null }),
    ]);
  });

  it("names a provisional with no line name by its short ID, and a replay still matches", async () => {
    const svc = makeReceiptService();
    const short = formatGtinDisplay(PROV);
    const lines = [{ gtin13: PROV, quantityDelta: 2, isProvisional: true, provisionalName: PROV }];

    await svc.applyDonation(TEST_ORG_ID, "8", lines);
    const replay = await svc.applyDonation(TEST_ORG_ID, "8", lines);

    expect(replay.replayed).toBe(true);
    expect(await db.inventoryProvisionalItem.findFirst({ where: { provisionalGtin13: PROV } })).toMatchObject({ name: short });
  });

  it("a refused donation line records the failure and its reason until a retry applies", async () => {
    const svc = makeReceiptService();
    const refused = [{ gtin13: GTIN, quantityDelta: 1, isProvisional: true }];

    await expect(svc.applyDonation(TEST_ORG_ID, "7", refused)).rejects.toMatchObject({ status: 400 });
    expect(await db.receivedInventoryDelta.findFirst()).toMatchObject({ sourceKey: "donation:7", status: "failed", failureReason: `Not a provisional Part ID: ${GTIN}` });
    expect(await svc.donationFailureReason(TEST_ORG_ID, "7")).toBe(`Not a provisional Part ID: ${GTIN}`);
    expect(await svc.donationFailureReason(TEST_ORG_ID_2, "7")).toBeNull();

    await svc.applyDonation(TEST_ORG_ID, "7", [{ gtin13: GTIN, quantityDelta: 1 }]);
    expect(await svc.donationFailureReason(TEST_ORG_ID, "7")).toBeNull();
    expect(await qty(TEST_ORG_ID)).toBe(1);
  });

  it("rejects malformed input at the boundary before touching stock", async () => {
    const svc = makeReceiptService();
    const bad: Array<[string, string, number, number | undefined]> = [
      ["blank org", " ", 1, undefined],
      ["zero quantity", TEST_ORG_ID, 0, undefined],
      ["negative quantity", TEST_ORG_ID, -2, undefined],
      ["fractional quantity", TEST_ORG_ID, 1.5, undefined],
      ["zero conversion factor", TEST_ORG_ID, 1, 0],
    ];
    for (const [label, orgId, quantityDelta, conversionFactor] of bad) {
      await expect(
        svc.applyReceipt(orgId, "r-bad", undefined, [{ gtin13: GTIN, quantityDelta, conversionFactor }]),
        label,
      ).rejects.toMatchObject({ status: 400 });
    }
    await expect(svc.applyDonation(TEST_ORG_ID, "", [{ gtin13: GTIN, quantityDelta: 1 }])).rejects.toMatchObject({
      status: 400,
    });
    expect(await qty(TEST_ORG_ID)).toBe(0);
    expect(await db.receivedInventoryDelta.count()).toBe(0);
  });

  it("a reconcile that throws after commit still reports success, and a retry is a replay", async () => {
    const reconcileProvisionalOnCreate = vi.fn(async () => {
      throw new Error("lock timeout");
    });
    const svc = makeReceiptService({ reconcileProvisionalOnCreate });
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const lines = [{ gtin13: PROV, quantityDelta: 2, isProvisional: true, provisionalName: "Widget" }];

    const first = await svc.applyReceipt(TEST_ORG_ID, "r-1", "Costco", lines);
    const again = await svc.applyReceipt(TEST_ORG_ID, "r-1", "Costco", lines);

    expect(reconcileProvisionalOnCreate).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalled();
    expect(first).toMatchObject({ success: true, replayed: false, updatedItems: [{ gtin13: PROV, newQuantity: 2 }] });
    expect(again).toEqual({ ...first, replayed: true });
    expect(await qty(TEST_ORG_ID, PROV)).toBe(2);
    expect(await db.receivedInventoryDelta.findFirst()).toMatchObject({ status: "applied", failureReason: null });
    expect(await db.inventoryProvisionalItem.findFirst({ where: { provisionalGtin13: PROV } })).toMatchObject({ reconcileLastError: "lock timeout" });
    logged.mockRestore();
  });
});

describeDb("part-unit quantities and stock counts", () => {
  const apply = (line: object, id = "r-1") => makeReceiptService().applyReceipt(TEST_ORG_ID, id, undefined, [{ gtin13: GTIN, quantityDelta: 2.5, ...line }]);
  const log = () => db.inventoryLog.findFirstOrThrow({ where: { gtin13: GTIN } });

  it("adds quantity × factor when that is whole, logging the receipt's quantity and factor", async () => {
    await apply({ conversionFactor: 36 });
    expect(await qty(TEST_ORG_ID)).toBe(90);
    expect(await log()).toMatchObject({ rawQuantity: null, receiptQuantity: 2.5, conversionFactor: 36, stockCount: null, valueAfter: "90" });
  });

  it("adds a chosen count in place of quantity × factor and logs it", async () => {
    await apply({ conversionFactor: 3, stockCount: 8 });
    expect(await qty(TEST_ORG_ID)).toBe(8);
    expect(await log()).toMatchObject({ rawQuantity: null, receiptQuantity: 2.5, conversionFactor: 3, stockCount: 8, valueAfter: "8" });
  });

  it("logs a whole quantity as before, with the count beside it", async () => {
    await apply({ quantityDelta: 2, conversionFactor: 3, stockCount: 5 });
    expect(await qty(TEST_ORG_ID)).toBe(5);
    expect(await log()).toMatchObject({ rawQuantity: 2, receiptQuantity: null, conversionFactor: 3, stockCount: 5 });
  });

  it("adds a provisional part's chosen count", async () => {
    await apply({ gtin13: PROV, conversionFactor: 3, stockCount: 8, isProvisional: true, provisionalName: "Felt" });
    expect(await qty(TEST_ORG_ID, PROV)).toBe(8);
  });

  it("refuses a result that isn't whole with no count, and any count that isn't a positive whole number", async () => {
    await expect(apply({ conversionFactor: 3 })).rejects.toMatchObject({ status: 400, message: expect.stringContaining("needs a stock count") });
    for (const stockCount of [0, -1, 7.5]) await expect(apply({ conversionFactor: 3, stockCount })).rejects.toMatchObject({ status: 400 });
    expect(await qty(TEST_ORG_ID)).toBe(0);
  });

  it("answers the same counted delta as a replay, and a different count as a 409", async () => {
    await apply({ conversionFactor: 3, stockCount: 8 });
    expect(await apply({ conversionFactor: 3, stockCount: 8 })).toMatchObject({ replayed: true });
    await expect(apply({ conversionFactor: 3, stockCount: 7 })).rejects.toMatchObject({ status: 409 });
    expect(await qty(TEST_ORG_ID)).toBe(8);
  });

  it("replays against a stored delta that has no stockCount key", async () => {
    const lineItems = [{ gtin13: GTIN, quantityDelta: 2, isDelayed: false, lineItemId: null, isProvisional: false, provisionalName: null, conversionFactor: 3, conversionVersion: 1 }];
    await db.receivedInventoryDelta.create({
      data: {
        orgId: TEST_ORG_ID, sourceKey: "receipt:r-1", receiptId: "r-1", status: "applied", resultJson: JSON.stringify([{ gtin13: GTIN, newQuantity: 6 }]),
        deltaJson: JSON.stringify({ source: { kind: "receipt", receiptId: "r-1", retailer: null }, lineItems }),
      },
    });
    expect(await apply({ quantityDelta: 2, conversionFactor: 3 })).toMatchObject({ replayed: true, updatedItems: [{ gtin13: GTIN, newQuantity: 6 }] });
    expect(await qty(TEST_ORG_ID)).toBe(0);
  });

  it("queues a backordered line as the stock it adds, keeping the receipt's figures", async () => {
    await apply({ conversionFactor: 36, isDelayed: true, lineItemId: 1 }, "r-1");
    await apply({ conversionFactor: 3, stockCount: 8, isDelayed: true, lineItemId: 1 }, "r-2");
    await apply({ quantityDelta: 2, conversionFactor: 3, isDelayed: true, lineItemId: 1 }, "r-3");
    expect(await db.receiveQueue.findMany({ orderBy: { receiptId: "asc" } })).toMatchObject([
      { quantity: 90, conversionFactor: 1, receiptQuantity: 2.5, receiptFactor: 36, stockCount: null },
      { quantity: 8, conversionFactor: 1, receiptQuantity: 2.5, receiptFactor: 3, stockCount: 8 },
      { quantity: 2, conversionFactor: 3, receiptQuantity: null, receiptFactor: null, stockCount: null },
    ]);
    expect(await qty(TEST_ORG_ID)).toBe(0);
  });
});

describeDb("an apply that loses to a duplicate committing first", () => {
  const LINE = { gtin13: GTIN, quantityDelta: 5 };

  /** Applies receipt r-2 while another transaction holds the same source applied with `quantityDelta`, committing once the apply waits on it. */
  async function applyBehindDuplicate(quantityDelta: number) {
    const lineItems = [{ ...LINE, quantityDelta, isDelayed: false, lineItemId: null, isProvisional: false, provisionalName: null, conversionFactor: 1, conversionVersion: 1 }];
    const deltaJson = JSON.stringify({ source: { kind: "receipt", receiptId: "r-2", retailer: null }, lineItems });
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let held!: (pid: number) => void;
    const isHeld = new Promise<number>((r) => (held = r));
    const holder = db.$transaction(
      async (tx) => {
        await tx.receivedInventoryDelta.create({
          data: { orgId: TEST_ORG_ID, sourceKey: "receipt:r-2", receiptId: "r-2", deltaJson, status: "applied", resultJson: JSON.stringify([{ gtin13: GTIN, newQuantity: 5 }]) },
        });
        held(await backendPid(tx));
        await released;
      },
      { timeout: 20_000 },
    );
    const holderPid = await isHeld;
    const result = Promise.allSettled([makeReceiptService().applyReceipt(TEST_ORG_ID, "r-2", undefined, [LINE])]).then(([r]) => r);
    try {
      await waitersBehind(db, holderPid);
    } finally {
      release();
      await holder;
    }
    return result;
  }

  it("answers with the duplicate's result and adds nothing", async () => {
    expect(await applyBehindDuplicate(5)).toMatchObject({
      status: "fulfilled",
      value: { success: true, replayed: true, updatedItems: [{ gtin13: GTIN, newQuantity: 5 }] },
    });
    expect(await qty(TEST_ORG_ID)).toBe(0);
    expect(await db.inventoryLog.count()).toBe(0);
  });

  it("is a 409 when the duplicate's delta differs, and the applied record stands", async () => {
    expect(await applyBehindDuplicate(6)).toMatchObject({ status: "rejected", reason: { status: 409 } });
    expect(await qty(TEST_ORG_ID)).toBe(0);
    expect(await db.receivedInventoryDelta.findMany()).toMatchObject([{ status: "applied", failureReason: null }]);
  });
});

describeDb("a reconcile whose failure can't be recorded either", () => {
  it("still reports the receipt applied", async () => {
    const svc = makeReceiptService({ reconcileProvisionalOnCreate: async () => { throw new Error("lock timeout"); } });
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const record = vi.spyOn(db.inventoryProvisionalItem, "updateMany").mockRejectedValueOnce(new Error("db blip"));
    try {
      const result = await svc.applyReceipt(TEST_ORG_ID, "r-1", undefined, [{ gtin13: PROV, quantityDelta: 2, isProvisional: true }]);
      expect(result).toMatchObject({ success: true, replayed: false });
      expect(record).toHaveBeenCalledTimes(1);
    } finally {
      record.mockRestore();
      logged.mockRestore();
    }
    expect(await qty(TEST_ORG_ID, PROV)).toBe(2);
    expect(await db.receivedInventoryDelta.findFirst()).toMatchObject({ status: "applied", failureReason: null });
  });
});
