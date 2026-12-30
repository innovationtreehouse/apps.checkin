/**
 * Concurrent stock writers must not lose an add, a queued line is received once, and a
 * resolution that arrives before its provisional row keeps the event's conversion factor.
 * Real Postgres; describeDb skips without one.
 */
import { backendPid, waitersBehind } from "@checkin/pg-test-harness";
import { describe, expect, it } from "vitest";
import { describeDb, unsealed } from "../helpers/db";
import { db } from "../../lib/db/index";
import { methodsFor } from "../../lib/mergeConflictMethods";
import { createInventoryRepository } from "../../lib/repositories/inventoryRepository";
import { createProvisionalItemRepository } from "../../lib/repositories/provisionalItemRepository";
import { createProvisionalResolutionRepository } from "../../lib/repositories/provisionalResolutionRepository";
import { createReceiveQueueRepository } from "../../lib/repositories/receiveQueueRepository";
import { applyQtyChangeIn, createInventoryService } from "../../lib/services/inventoryService";
import { createProvisionalItemService, receivingGtin13 } from "../../lib/services/provisionalItemService";
import { createReceiptService } from "../../lib/services/receiptService";
import { createReceiveQueueService } from "../../lib/services/receiveQueueService";
import { setupIntegrationDb } from "../helpers/setup";
import { TEST_ORG_ID } from "../helpers/seed";

setupIntegrationDb();

const GTIN = "0000000000031";
const PROVISIONAL = "0200002700018";
const REAL = "0000000000048";

function services() {
  const inventoryRepo = createInventoryRepository(db);
  const provisionalItemService = createProvisionalItemService({
    provisionalRepo: createProvisionalItemRepository(db),
    resolutionRepo: createProvisionalResolutionRepository(db),
    inventoryRepo,
    db,
  });
  const receiveQueueRepo = createReceiveQueueRepository(db);
  return {
    inventory: createInventoryService({ inventoryRepo, db }),
    provisional: provisionalItemService,
    receipts: createReceiptService({ provisionalItemService, inventoryRepo, db }),
    queue: createReceiveQueueService({ receiveQueueRepo, db }),
  };
}

async function qty(gtin13: string) {
  return (await db.orgItem.findFirst({ where: { orgId: TEST_ORG_ID, gtin13 } }))?.existingQuantity ?? 0;
}

describeDb("stock write concurrency", () => {
  it("concurrent receipts on one GTIN keep every add", async () => {
    const { receipts } = services();
    await Promise.all(
      Array.from({ length: 10 }, (_, i) => receipts.applyReceipt(TEST_ORG_ID, `c-${i}`, undefined, [{ gtin13: GTIN, quantityDelta: 2 }])),
    );
    expect(await qty(GTIN)).toBe(20);
    const after = (await db.inventoryLog.findMany({ where: { gtin13: GTIN } })).map((l) => Number(l.valueAfter)).sort((a, b) => a - b);
    expect(after).toEqual([2, 4, 6, 8, 10, 12, 14, 16, 18, 20]);
  });

  it("concurrent fulfils of one queued line add its stock once", async () => {
    const { queue } = services();
    const line = await db.receiveQueue.create({
      data: { orgId: TEST_ORG_ID, gtin13: GTIN, quantity: 3, conversionFactor: 2, receiptId: "q-1", lineItemId: 1 },
    });
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => queue.fulfill(line.id, TEST_ORG_ID, 1)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await qty(GTIN)).toBe(6);
  });

  it("a merge racing receipts on the provisional and real GTINs keeps every add", async () => {
    const { receipts, provisional } = services();
    await receipts.applyReceipt(TEST_ORG_ID, "m-0", undefined, [
      { gtin13: PROVISIONAL, quantityDelta: 5, isProvisional: true },
      { gtin13: REAL, quantityDelta: 7 },
    ]);
    await Promise.all([
      provisional.mapProvisionalToExisting(TEST_ORG_ID, PROVISIONAL, REAL, 1),
      ...Array.from({ length: 5 }, (_, i) => receipts.applyReceipt(TEST_ORG_ID, `m-${i + 1}`, undefined, [{ gtin13: REAL, quantityDelta: 1 }])),
    ]);
    expect(await qty(REAL)).toBe(17);
  });

  it("a rename merge racing the first receipt on the real GTIN keeps both counts", async () => {
    const { receipts, provisional } = services();
    await receipts.applyReceipt(TEST_ORG_ID, "r-0", undefined, [{ gtin13: PROVISIONAL, quantityDelta: 5, isProvisional: true }]);

    // The first receipt on the real GTIN holds its new row uncommitted while the merge runs.
    let commit!: () => void;
    const gate = new Promise<void>((r) => (commit = r));
    let inserted!: (pid: number) => void;
    const rowInserted = new Promise<number>((r) => (inserted = r));
    const receipt = db.$transaction(async (tx) => {
      await applyQtyChangeIn(tx, TEST_ORG_ID, REAL, 3, { userId: null, changeType: "received", receiptId: "r-1" });
      inserted(await backendPid(tx));
      await gate;
    });
    const holderPid = await rowInserted;
    const merge = provisional.mapProvisionalToExisting(TEST_ORG_ID, PROVISIONAL, REAL, 1);
    await waitersBehind(db, holderPid);
    commit();
    await Promise.all([receipt, merge]);

    expect(await qty(REAL)).toBe(8);
    expect(await db.orgItem.findFirst({ where: { orgId: TEST_ORG_ID, gtin13: PROVISIONAL } })).toBeNull();
  });

  it("an edit without a count, racing a receipt add, keeps the add", async () => {
    const { inventory } = services();
    await db.orgItem.create({ data: { orgId: TEST_ORG_ID, gtin13: GTIN, existingQuantity: 1 } });

    let commit!: () => void;
    const gate = new Promise<void>((r) => (commit = r));
    let added!: (pid: number) => void;
    const rowAdded = new Promise<number>((r) => (added = r));
    const receipt = db.$transaction(async (tx) => {
      await applyQtyChangeIn(tx, TEST_ORG_ID, GTIN, 1, { userId: null, changeType: "received", receiptId: "p-1" });
      added(await backendPid(tx));
      await gate;
    });
    const holderPid = await rowAdded;
    const edit = inventory.updateItem(TEST_ORG_ID, GTIN, { desiredQuantity: 4, expectedDesiredQuantity: 0 }, 1);
    await waitersBehind(db, holderPid);
    commit();
    await Promise.all([receipt, edit]);

    expect(await db.orgItem.findFirst({ where: { orgId: TEST_ORG_ID, gtin13: GTIN } })).toMatchObject({
      existingQuantity: 2, desiredQuantity: 4,
    });
    expect(await db.inventoryLog.findMany({ where: { gtin13: GTIN, changeType: "manual" } })).toMatchObject([
      { fieldChanged: "desiredQuantity", valueBefore: "0", valueAfter: "4" },
    ]);
  });

  it("concurrent conflict resolves apply once", async () => {
    const { provisional } = services();
    await db.orgItem.createMany({
      data: [
        { orgId: TEST_ORG_ID, gtin13: PROVISIONAL, existingQuantity: 4 },
        { orgId: TEST_ORG_ID, gtin13: REAL, existingQuantity: 6 },
      ],
    });
    const conflict = await db.inventoryMergeConflict.create({
      data: { orgId: TEST_ORG_ID, provisionalGtin13: PROVISIONAL, realGtin13: REAL, conflictType: "uom_mismatch", sourceEventId: 9 },
    });
    const results = await Promise.allSettled(
      Array.from({ length: 3 }, () => provisional.resolveConflict(conflict.id, TEST_ORG_ID, { quantityMethod: "sum" }, 1)),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await qty(REAL)).toBe(10);
    expect(await db.inventoryLog.count({ where: { gtin13: REAL } })).toBe(1);
  });

  it.each(["use_existing", "use_provisional", "sum"] as const)("%s logs a copy of the removed provisional row", async (quantityMethod) => {
    const { provisional } = services();
    const shelf = await db.location.create({ data: { orgId: TEST_ORG_ID, name: "shelf" } });
    const backstock = await db.location.create({ data: { orgId: TEST_ORG_ID, name: "backstock" } });
    await db.orgItem.createMany({
      data: [
        { orgId: TEST_ORG_ID, gtin13: PROVISIONAL, existingQuantity: 12, desiredQuantity: 8, locationId: shelf.id, backstockLocationId: backstock.id },
        { orgId: TEST_ORG_ID, gtin13: REAL, existingQuantity: 5 },
      ],
    });
    const conflict = await db.inventoryMergeConflict.create({
      data: { orgId: TEST_ORG_ID, provisionalGtin13: PROVISIONAL, realGtin13: REAL, conflictType: "uom_mismatch", sourceEventId: 12 },
    });

    await provisional.resolveConflict(conflict.id, TEST_ORG_ID, { quantityMethod }, 42, "manager");

    const log = await db.inventoryLog.findFirst({ where: { gtin13: PROVISIONAL, fieldChanged: "deleted" } });
    expect(log).toMatchObject({ orgId: TEST_ORG_ID, userId: 42, username: "manager", changeType: "manual", valueAfter: null });
    expect(JSON.parse(log?.valueBefore ?? "{}")).toEqual({
      existingQuantity: 12, desiredQuantity: 8, locationId: shelf.id, backstockLocationId: backstock.id,
    });
  });

  describe("a merge removing the provisional row", () => {
    const removalLog = () => db.inventoryLog.findFirst({ where: { gtin13: PROVISIONAL, fieldChanged: "deleted" } });

    async function seedProvisional() {
      const { receipts } = services();
      await receipts.applyReceipt(TEST_ORG_ID, "d-0", undefined, [{ gtin13: PROVISIONAL, quantityDelta: 5, isProvisional: true }]);
      const shelf = await db.location.create({ data: { orgId: TEST_ORG_ID, name: "shelf" } });
      await db.orgItem.update({
        where: { orgGtin: { orgId: TEST_ORG_ID, gtin13: PROVISIONAL } },
        data: { desiredQuantity: 8, locationId: shelf.id },
      });
      return shelf;
    }

    it.each([
      ["with stock", 7, 12],
      ["with none", 0, 5],
    ])("logs a copy when the real row exists %s, because the row's settings are dropped", async (_label, realQty, merged) => {
      const shelf = await seedProvisional();
      await db.orgItem.create({ data: { orgId: TEST_ORG_ID, gtin13: REAL, existingQuantity: realQty } });

      await services().provisional.mapProvisionalToExisting(TEST_ORG_ID, PROVISIONAL, REAL, 1);

      expect(await qty(REAL)).toBe(merged);
      const log = await removalLog();
      expect(log).toMatchObject({ orgId: TEST_ORG_ID, userId: null, username: null, changeType: "automatic", valueAfter: null });
      expect(JSON.parse(log?.valueBefore ?? "{}")).toEqual({
        existingQuantity: 5, desiredQuantity: 8, locationId: shelf.id, backstockLocationId: null,
      });
    });

    it("logs no copy when the row is renamed onto a new real row, which keeps its settings", async () => {
      const shelf = await seedProvisional();

      await services().provisional.mapProvisionalToExisting(TEST_ORG_ID, PROVISIONAL, REAL, 1);

      expect(await db.orgItem.findFirst({ where: { orgId: TEST_ORG_ID, gtin13: REAL } })).toMatchObject({
        existingQuantity: 5, desiredQuantity: 8, locationId: shelf.id,
      });
      expect(await removalLog()).toBeNull();
    });
  });

  describe("when the provisional holds no stock", () => {
    const openConflict = () =>
      db.inventoryMergeConflict.create({
        data: { orgId: TEST_ORG_ID, provisionalGtin13: PROVISIONAL, realGtin13: REAL, conflictType: "uom_mismatch", sourceEventId: 11 },
      });

    it.each([
      ["a zero count", async () => { await db.orgItem.create({ data: { orgId: TEST_ORG_ID, gtin13: PROVISIONAL, existingQuantity: 0, desiredQuantity: 8 } }); }],
      ["no row", async () => {}],
    ])("use_provisional is refused with %s, leaving the real count and the conflict alone", async (_label, seedProvisional) => {
      const { provisional } = services();
      await db.orgItem.create({ data: { orgId: TEST_ORG_ID, gtin13: REAL, existingQuantity: 12 } });
      await seedProvisional();
      const conflict = await openConflict();

      await expect(provisional.resolveConflict(conflict.id, TEST_ORG_ID, { quantityMethod: "use_provisional" }, 1))
        .rejects.toMatchObject({ status: 409 });

      expect(await qty(REAL)).toBe(12);
      expect(await db.inventoryMergeConflict.findUnique({ where: { id: conflict.id } })).toMatchObject({ status: "pending" });
    });

    it("use_provisional is refused on a removed real row, keeping the provisional's settings", async () => {
      const { provisional } = services();
      await db.orgItem.create({ data: { orgId: TEST_ORG_ID, gtin13: PROVISIONAL, existingQuantity: 0, desiredQuantity: 8 } });
      const conflict = await openConflict();

      await expect(provisional.resolveConflict(conflict.id, TEST_ORG_ID, { quantityMethod: "use_provisional" }, 1))
        .rejects.toMatchObject({ status: 409 });

      expect(await db.orgItem.findFirst({ where: { orgId: TEST_ORG_ID, gtin13: PROVISIONAL } })).toMatchObject({ desiredQuantity: 8 });
    });

    it.each(["use_existing", "sum"] as const)("%s still closes it at the real count", async (quantityMethod) => {
      const { provisional } = services();
      await db.orgItem.create({ data: { orgId: TEST_ORG_ID, gtin13: REAL, existingQuantity: 12 } });
      const conflict = await openConflict();

      await provisional.resolveConflict(conflict.id, TEST_ORG_ID, { quantityMethod }, 1);

      expect(await qty(REAL)).toBe(12);
      expect(await db.inventoryMergeConflict.findUnique({ where: { id: conflict.id } })).toMatchObject({ status: "resolved" });
    });

    it("the page offers use_provisional only for a provisional with stock", () => {
      const offered = (quantity: number) => methodsFor(quantity).map((m) => m.value);
      expect(offered(0)).toEqual(["use_existing", "sum"]);
      expect(offered(1)).toEqual(["use_existing", "use_provisional", "sum"]);
    });
  });

  describe("after the real item's row was removed", () => {
    async function conflictOverRemovedRealItem() {
      await db.orgItem.create({
        data: { orgId: TEST_ORG_ID, gtin13: PROVISIONAL, existingQuantity: 4, desiredQuantity: 8 },
      });
      return db.inventoryMergeConflict.create({
        data: { orgId: TEST_ORG_ID, provisionalGtin13: PROVISIONAL, realGtin13: REAL, conflictType: "uom_mismatch", sourceEventId: 10 },
      });
    }

    it.each(["use_provisional", "sum"] as const)("%s closes it and lands the provisional stock on a new real row", async (quantityMethod) => {
      const { provisional } = services();
      const conflict = await conflictOverRemovedRealItem();

      await provisional.resolveConflict(conflict.id, TEST_ORG_ID, { quantityMethod }, 1);

      expect(await db.inventoryMergeConflict.findUnique({ where: { id: conflict.id } })).toMatchObject({ status: "resolved" });
      expect(await db.orgItem.findFirst({ where: { orgId: TEST_ORG_ID, gtin13: REAL } })).toMatchObject({ existingQuantity: 4, desiredQuantity: 8 });
      expect(await db.orgItem.findFirst({ where: { orgId: TEST_ORG_ID, gtin13: PROVISIONAL } })).toBeNull();
      expect(await db.inventoryLog.findFirst({ where: { gtin13: REAL } })).toMatchObject({ valueBefore: "0", valueAfter: "4" });
    });

    it("keeps a first receipt that creates the real row while the resolve runs", async () => {
      const { provisional } = services();
      const conflict = await conflictOverRemovedRealItem();

      // The receipt's insert is uncommitted, so the resolve sees no real row and waits on the unique index.
      let resolving!: Promise<unknown>;
      await db.$transaction(async (tx) => {
        await tx.orgItem.create({ data: { orgId: TEST_ORG_ID, gtin13: REAL, existingQuantity: 3 } });
        resolving = provisional.resolveConflict(conflict.id, TEST_ORG_ID, { quantityMethod: "use_provisional" }, 1);
        await waitersBehind(db, await backendPid(tx));
      });
      await resolving;

      expect(await qty(REAL)).toBe(7);
      expect(await db.inventoryLog.findFirst({ where: { gtin13: REAL } })).toMatchObject({ valueBefore: "3", valueAfter: "7" });
    });

    it("use_existing closes it without bringing the removed row back", async () => {
      const { provisional } = services();
      const conflict = await conflictOverRemovedRealItem();

      await provisional.resolveConflict(conflict.id, TEST_ORG_ID, { quantityMethod: "use_existing" }, 1);

      expect(await db.inventoryMergeConflict.findUnique({ where: { id: conflict.id } })).toMatchObject({ status: "resolved" });
      expect(await db.orgItem.findFirst({ where: { orgId: TEST_ORG_ID, gtin13: REAL } })).toBeNull();
    });
  });
});

describeDb("reconcile-on-create conversion factor", () => {
  it("a resolution recorded before its provisional row merges under the event's factor", async () => {
    const { receipts, provisional } = services();
    await db.orgItem.create({ data: { orgId: TEST_ORG_ID, gtin13: REAL, existingQuantity: 12 } });

    // Event first: the real item counts in packs of 6. No provisional row exists yet.
    await provisional.mapProvisionalToExisting(TEST_ORG_ID, PROVISIONAL, REAL, 77, 6);
    expect(await db.inventoryProvisionalResolution.findFirst()).toMatchObject({ conversionFactor: 6 });

    // The provisional arrives counted as each (factor 1): units differ, so it parks a conflict.
    await receipts.applyReceipt(TEST_ORG_ID, "f-1", undefined, [{ gtin13: PROVISIONAL, quantityDelta: 3, isProvisional: true }]);

    expect(await db.inventoryMergeConflict.findFirst()).toMatchObject({
      conflictType: "uom_mismatch", provisionalConversionFactor: 1, existingConversionFactor: 6, sourceEventId: 77,
    });
    expect(await qty(REAL)).toBe(12);
  });
});

describeDb("merge after a concurrent resolution", () => {
  const provisionalItem = (conversionFactor: number) =>
    db.inventoryProvisionalItem.create({
      data: { orgId: TEST_ORG_ID, provisionalGtin13: PROVISIONAL, name: "Widget", usageBehavior: "Unknown", conversionFactor },
    });

  it("a merge that read the status before a reconcile renamed the provisional does nothing", async () => {
    const { provisional: reconcile } = services();
    await provisionalItem(2);
    await db.orgItem.create({ data: { orgId: TEST_ORG_ID, gtin13: PROVISIONAL, existingQuantity: 4 } });

    // The call-out reads the provisional as pending, then waits while the reconcile renames it.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let read!: () => void;
    const statusRead = new Promise<void>((r) => (read = r));
    const repo = createProvisionalItemRepository(db);
    const stale = createProvisionalItemService({
      provisionalRepo: {
        ...repo,
        findByGtin: async (orgId, gtin13) => {
          const row = await repo.findByGtin(orgId, gtin13);
          read();
          await gate;
          return row;
        },
      },
      resolutionRepo: createProvisionalResolutionRepository(db),
      inventoryRepo: createInventoryRepository(db),
      db,
    });
    const callOut = stale.mapProvisionalToExisting(TEST_ORG_ID, PROVISIONAL, REAL, 5, 1);
    await statusRead;
    await reconcile.mapProvisionalToExisting(TEST_ORG_ID, PROVISIONAL, REAL, 5, 1);
    release();
    await callOut;

    expect(await qty(REAL)).toBe(4);
    expect(await db.inventoryMergeConflict.count()).toBe(0);
    expect(await db.provisionalItemLog.count()).toBe(1);
  });

  it("a queued provisional line with an open unit conflict lands on the provisional GTIN", async () => {
    const { queue } = services();
    await unsealed().inventoryProvisionalItem.update({
      where: { id: (await provisionalItem(2)).id },
      data: { status: "mapped_to_existing", resolvedToGtin13: REAL },
    });
    await db.orgItem.createMany({
      data: [
        { orgId: TEST_ORG_ID, gtin13: PROVISIONAL, existingQuantity: 4 },
        { orgId: TEST_ORG_ID, gtin13: REAL, existingQuantity: 6 },
      ],
    });
    await db.inventoryMergeConflict.create({
      data: {
        orgId: TEST_ORG_ID, provisionalGtin13: PROVISIONAL, realGtin13: REAL, conflictType: "uom_mismatch",
        provisionalConversionFactor: 2, existingConversionFactor: 1, sourceEventId: 11,
      },
    });
    const line = await db.receiveQueue.create({
      data: { orgId: TEST_ORG_ID, gtin13: PROVISIONAL, quantity: 1, conversionFactor: 2, receiptId: "d-1", lineItemId: 1 },
    });

    await queue.fulfill(line.id, TEST_ORG_ID, 1);

    expect(await qty(PROVISIONAL)).toBe(6);
    expect(await qty(REAL)).toBe(6);
  });

  it("a fulfil racing a rename merge receives under the real GTIN and leaves no provisional row", async () => {
    const { provisional, queue } = services();
    await provisionalItem(1);
    await db.orgItem.create({ data: { orgId: TEST_ORG_ID, gtin13: PROVISIONAL, existingQuantity: 5 } });
    const line = await db.receiveQueue.create({
      data: { orgId: TEST_ORG_ID, gtin13: PROVISIONAL, quantity: 3, conversionFactor: 1, receiptId: "o-1", lineItemId: 1 },
    });

    // Hold the provisional row so the merge queues on it first, then the fulfil behind it.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let locked!: (pid: number) => void;
    const rowLocked = new Promise<number>((r) => (locked = r));
    const holder = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM org_items WHERE org_id = ${TEST_ORG_ID} AND gtin13 = ${PROVISIONAL} FOR UPDATE`;
      locked(await backendPid(tx));
      await gate;
    });
    const holderPid = await rowLocked;
    const merge = provisional.mapProvisionalToExisting(TEST_ORG_ID, PROVISIONAL, REAL, 13, 1);
    await waitersBehind(db, holderPid, 1);
    const fulfil = queue.fulfill(line.id, TEST_ORG_ID, 1);
    await waitersBehind(db, holderPid, 2);
    release();
    await Promise.all([holder, merge, fulfil]);

    expect(await qty(REAL)).toBe(8);
    expect(await db.orgItem.findFirst({ where: { orgId: TEST_ORG_ID, gtin13: PROVISIONAL } })).toBeNull();
  });

  it("a resolve waits for a stock add that routed to the provisional, and settles that stock", async () => {
    const { provisional } = services();
    await unsealed().inventoryProvisionalItem.update({
      where: { id: (await provisionalItem(2)).id },
      data: { status: "mapped_to_existing", resolvedToGtin13: REAL },
    });
    const conflict = await db.inventoryMergeConflict.create({
      data: {
        orgId: TEST_ORG_ID, provisionalGtin13: PROVISIONAL, realGtin13: REAL, conflictType: "uom_mismatch",
        provisionalConversionFactor: 2, existingConversionFactor: 1, sourceEventId: 12,
      },
    });

    // A stock add with no org-item row on either GTIN routes to the provisional under the open conflict.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let routed!: (pid: number) => void;
    const isRouted = new Promise<number>((r) => (routed = r));
    let target = "";
    const add = db.$transaction(async (tx) => {
      target = await receivingGtin13(tx, TEST_ORG_ID, PROVISIONAL);
      routed(await backendPid(tx));
      await gate;
      await applyQtyChangeIn(tx, TEST_ORG_ID, target, 3, { userId: null, changeType: "received", receiptId: "s-1" });
    });
    const addPid = await isRouted;
    const resolve = provisional.resolveConflict(conflict.id, TEST_ORG_ID, { quantityMethod: "sum" }, 1);
    try {
      await waitersBehind(db, addPid);
    } finally {
      release();
      await add;
    }
    await resolve;

    expect(target).toBe(PROVISIONAL);
    expect(await qty(REAL)).toBe(3);
    expect(await db.orgItem.findFirst({ where: { orgId: TEST_ORG_ID, gtin13: PROVISIONAL } })).toBeNull();
  });

  it("a merge into a real row holding none carries the provisional count with no factor check", async () => {
    const { provisional } = services();
    await provisionalItem(2);
    await db.orgItem.createMany({
      data: [
        { orgId: TEST_ORG_ID, gtin13: PROVISIONAL, existingQuantity: 4 },
        { orgId: TEST_ORG_ID, gtin13: REAL, existingQuantity: 0 },
      ],
    });

    await provisional.mapProvisionalToExisting(TEST_ORG_ID, PROVISIONAL, REAL, 17, 1);

    expect(await qty(REAL)).toBe(4);
    expect(await db.orgItem.findFirst({ where: { orgId: TEST_ORG_ID, gtin13: PROVISIONAL } })).toBeNull();
    expect(await db.inventoryMergeConflict.count()).toBe(0);
  });

  it("a fulfil racing an approve of a provisional with no stock row receives under the real GTIN", async () => {
    const { provisional, queue } = services();
    await provisionalItem(1);
    const line = await db.receiveQueue.create({
      data: { orgId: TEST_ORG_ID, gtin13: PROVISIONAL, quantity: 3, conversionFactor: 1, receiptId: "a-1", lineItemId: 1 },
    });

    // Hold the provisional's row so the approve queues on it first, then the fulfil behind it.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let locked!: (pid: number) => void;
    const rowLocked = new Promise<number>((r) => (locked = r));
    const holder = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM provisional_items WHERE org_id = ${TEST_ORG_ID} AND provisional_gtin13 = ${PROVISIONAL} FOR UPDATE`;
      locked(await backendPid(tx));
      await gate;
    });
    const holderPid = await rowLocked;
    const approve = provisional.approveProvisional(TEST_ORG_ID, PROVISIONAL, REAL, 21, 1);
    await waitersBehind(db, holderPid, 1);
    const fulfil = queue.fulfill(line.id, TEST_ORG_ID, 1);
    await waitersBehind(db, holderPid, 2);
    release();
    await Promise.all([holder, approve, fulfil]);

    expect(await qty(REAL)).toBe(3);
    expect(await db.orgItem.findFirst({ where: { orgId: TEST_ORG_ID, gtin13: PROVISIONAL } })).toBeNull();
  });

  it("an approve racing a fulfil that created the provisional's stock row carries that stock over", async () => {
    const { provisional, queue } = services();
    await provisionalItem(1);
    const line = await db.receiveQueue.create({
      data: { orgId: TEST_ORG_ID, gtin13: PROVISIONAL, quantity: 3, conversionFactor: 1, receiptId: "a-2", lineItemId: 1 },
    });

    // Hold the provisional's row so the fulfil queues on it first, then the approve behind it.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let locked!: (pid: number) => void;
    const rowLocked = new Promise<number>((r) => (locked = r));
    const holder = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM provisional_items WHERE org_id = ${TEST_ORG_ID} AND provisional_gtin13 = ${PROVISIONAL} FOR UPDATE`;
      locked(await backendPid(tx));
      await gate;
    });
    const holderPid = await rowLocked;
    const fulfil = queue.fulfill(line.id, TEST_ORG_ID, 1);
    await waitersBehind(db, holderPid, 1);
    const approve = provisional.approveProvisional(TEST_ORG_ID, PROVISIONAL, REAL, 22, 1);
    await waitersBehind(db, holderPid, 2);
    release();
    await Promise.all([holder, fulfil, approve]);

    expect(await qty(REAL)).toBe(3);
    expect(await db.orgItem.findFirst({ where: { orgId: TEST_ORG_ID, gtin13: PROVISIONAL } })).toBeNull();
  });

  it("a reject that read pending before an approve merged does nothing and leaves the approve standing", async () => {
    const { provisional } = services();
    await provisionalItem(1);
    await db.orgItem.create({ data: { orgId: TEST_ORG_ID, gtin13: PROVISIONAL, existingQuantity: 5 } });

    // Hold the provisional's row so the approve queues on it first, then the reject's claim behind it.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let locked!: (pid: number) => void;
    const rowLocked = new Promise<number>((r) => (locked = r));
    const holder = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM provisional_items WHERE org_id = ${TEST_ORG_ID} AND provisional_gtin13 = ${PROVISIONAL} FOR UPDATE`;
      locked(await backendPid(tx));
      await gate;
    });
    const holderPid = await rowLocked;
    const approve = provisional.approveProvisional(TEST_ORG_ID, PROVISIONAL, REAL, 23, 1);
    await waitersBehind(db, holderPid, 1);
    const reject = provisional.rejectProvisional(TEST_ORG_ID, PROVISIONAL, "dup");
    await waitersBehind(db, holderPid, 2);
    release();
    await Promise.all([holder, approve, reject]);

    expect(await db.inventoryProvisionalItem.findFirst()).toMatchObject({ status: "approved", resolvedToGtin13: REAL });
    expect(await qty(REAL)).toBe(5);
    expect(await db.provisionalItemLog.count({ where: { eventType: "rejected" } })).toBe(0);
  });

  it("an immediate receipt line on a resolved provisional receives under the real GTIN", async () => {
    const { receipts } = services();
    await unsealed().inventoryProvisionalItem.update({
      where: { id: (await provisionalItem(1)).id },
      data: { status: "approved", resolvedToGtin13: REAL },
    });
    await db.orgItem.create({ data: { orgId: TEST_ORG_ID, gtin13: REAL, existingQuantity: 4 } });

    const result = await receipts.applyReceipt(TEST_ORG_ID, "r-1", undefined, [{ gtin13: PROVISIONAL, quantityDelta: 2, isProvisional: true }]);

    expect(result.updatedItems).toEqual([{ gtin13: REAL, newQuantity: 6 }]);
    expect(await qty(REAL)).toBe(6);
    expect(await db.orgItem.findFirst({ where: { orgId: TEST_ORG_ID, gtin13: PROVISIONAL } })).toBeNull();
  });
});
