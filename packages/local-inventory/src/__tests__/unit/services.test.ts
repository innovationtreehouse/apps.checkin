/**
 * Service-layer business logic against a real Postgres (the throwaway harness DB) — no
 * mocks of the data layer. describeDb skips the suite when no database URL is present, so
 * the package stays green without Docker.
 */
import { expect, it } from "vitest";
import { describeDb } from "../helpers/db";
import { db } from "../../lib/db/index";
import { inventoryChangeTypeEnum } from "../../lib/db/schema";
import type { Prisma } from "../../generated/prisma/client";
import { createLocationRepository } from "../../lib/repositories/locationRepository";
import { createReceiveQueueRepository } from "../../lib/repositories/receiveQueueRepository";
import { createInventoryRepository } from "../../lib/repositories/inventoryRepository";
import { createLocationService } from "../../lib/services/locationService";
import { createReceiveQueueService } from "../../lib/services/receiveQueueService";
import { createInventoryService } from "../../lib/services/inventoryService";
import { setupIntegrationDb } from "../helpers/setup";
import { TEST_ORG_ID, TEST_ORG_ID_2 } from "../helpers/seed";

setupIntegrationDb();

// ── Shared factory helpers ────────────────────────────────────────────────────

function makeLocationService() {
  return createLocationService({ locationRepo: createLocationRepository(db), db });
}

function makeInventoryService() {
  return createInventoryService({ inventoryRepo: createInventoryRepository(db), db });
}

function makeReceiveQueueService() {
  return createReceiveQueueService({
    receiveQueueRepo: createReceiveQueueRepository(db),
    db,
  });
}

// ── LocationService ───────────────────────────────────────────────────────────

describeDb("LocationService", () => {
  it("creates and lists a location", async () => {
    const svc = makeLocationService();
    await svc.createLocation(TEST_ORG_ID, "  Warehouse A  ", 1);
    const list = await svc.listLocations(TEST_ORG_ID);
    expect(list).toHaveLength(1);
    expect(list[0].name).toBe("Warehouse A"); // trimmed
  });

  it("lists locations scoped to org", async () => {
    const svc = makeLocationService();
    await svc.createLocation(TEST_ORG_ID, "Org1 Loc", 1);
    await svc.createLocation(TEST_ORG_ID_2, "Org2 Loc", 1);
    const list = await svc.listLocations(TEST_ORG_ID);
    expect(list.every((l) => l.orgId === TEST_ORG_ID)).toBe(true);
    expect(list).toHaveLength(1);
  });

  it("updates a location name", async () => {
    const svc = makeLocationService();
    await svc.createLocation(TEST_ORG_ID, "Old Name", 1);
    const [loc] = await svc.listLocations(TEST_ORG_ID);
    await svc.updateLocation(loc.id, TEST_ORG_ID, "New Name", 1);
    const [updated] = await svc.listLocations(TEST_ORG_ID);
    expect(updated.name).toBe("New Name");
  });

  it("throws 404 updating a non-existent location", async () => {
    const svc = makeLocationService();
    await expect(svc.updateLocation(9999, TEST_ORG_ID, "X", 1)).rejects.toMatchObject({
      status: 404,
    });
  });

  it("throws 404 updating a location belonging to another org", async () => {
    const svc = makeLocationService();
    await svc.createLocation(TEST_ORG_ID_2, "Other org loc", 1);
    const [loc] = await svc.listLocations(TEST_ORG_ID_2);
    await expect(svc.updateLocation(loc.id, TEST_ORG_ID, "Hack", 1)).rejects.toMatchObject({
      status: 404,
    });
  });

  it("deletes an unused location", async () => {
    const svc = makeLocationService();
    await svc.createLocation(TEST_ORG_ID, "Temp", 1);
    const [loc] = await svc.listLocations(TEST_ORG_ID);
    await svc.deleteLocation(loc.id, TEST_ORG_ID, 1);
    expect(await svc.listLocations(TEST_ORG_ID)).toHaveLength(0);
  });

  it("throws 404 deleting a non-existent location", async () => {
    const svc = makeLocationService();
    await expect(svc.deleteLocation(9999, TEST_ORG_ID, 1)).rejects.toMatchObject({
      status: 404,
    });
  });

  it("throws 400 reassigning a location to itself", async () => {
    const svc = makeLocationService();
    await svc.createLocation(TEST_ORG_ID, "A", 1);
    const [loc] = await svc.listLocations(TEST_ORG_ID);
    await expect(svc.reassignLocation(loc.id, loc.id, TEST_ORG_ID, 1)).rejects.toMatchObject({
      status: 400,
    });
  });

  it("throws 404 reassigning when target location not found", async () => {
    const svc = makeLocationService();
    await svc.createLocation(TEST_ORG_ID, "Source", 1);
    const [source] = await svc.listLocations(TEST_ORG_ID);
    await expect(svc.reassignLocation(source.id, 9999, TEST_ORG_ID, 1)).rejects.toMatchObject({
      status: 404,
    });
  });

  async function twoLocations() {
    const source = await db.location.create({ data: { orgId: TEST_ORG_ID, name: "Source" } });
    const target = await db.location.create({ data: { orgId: TEST_ORG_ID, name: "Target" } });
    const other = await db.location.create({ data: { orgId: TEST_ORG_ID, name: "Other" } });
    return { S: source.id, T: target.id, X: other.id };
  }

  function moveLog() {
    return db.inventoryLog.findMany({
      where: { orgId: TEST_ORG_ID },
      select: { gtin13: true, fieldChanged: true, valueBefore: true, valueAfter: true, changeType: true, userId: true, username: true },
      orderBy: [{ gtin13: "asc" }, { fieldChanged: "asc" }],
    });
  }

  it("logs one entry per field a move changes, and none for items it leaves alone", async () => {
    const { S, T, X } = await twoLocations();
    await db.orgItem.createMany({
      data: [
        { orgId: TEST_ORG_ID, gtin13: "2000000000001", locationId: S, backstockLocationId: X },
        { orgId: TEST_ORG_ID, gtin13: "2000000000002", locationId: X, backstockLocationId: S },
        { orgId: TEST_ORG_ID, gtin13: "2000000000003", locationId: X, backstockLocationId: T },
        { orgId: TEST_ORG_ID_2, gtin13: "2000000000004", locationId: S },
      ],
    });

    await makeLocationService().reassignLocation(S, T, TEST_ORG_ID, 7, "manager");

    expect(await moveLog()).toEqual([
      { gtin13: "2000000000001", fieldChanged: "locationId", valueBefore: String(S), valueAfter: String(T), changeType: "manual", userId: 7, username: "manager" },
      { gtin13: "2000000000002", fieldChanged: "backstockLocationId", valueBefore: String(S), valueAfter: String(T), changeType: "manual", userId: 7, username: "manager" },
    ]);
    expect(await db.orgItem.findMany({ where: { orgId: TEST_ORG_ID }, orderBy: { gtin13: "asc" }, select: { locationId: true, backstockLocationId: true } }))
      .toEqual([
        { locationId: T, backstockLocationId: X },
        { locationId: X, backstockLocationId: T },
        { locationId: X, backstockLocationId: T },
      ]);
  });

  it("logs each backstock clear the move causes as a side effect, under the user who moved", async () => {
    const { S, T } = await twoLocations();
    await db.orgItem.createMany({
      data: [
        { orgId: TEST_ORG_ID, gtin13: "2000000000011", locationId: S, backstockLocationId: T },
        { orgId: TEST_ORG_ID, gtin13: "2000000000012", locationId: T, backstockLocationId: S },
      ],
    });

    await makeLocationService().reassignLocation(S, T, TEST_ORG_ID, 7, "manager");

    expect(await moveLog()).toEqual([
      { gtin13: "2000000000011", fieldChanged: "backstockLocationId", valueBefore: String(T), valueAfter: null, changeType: "side_effect", userId: 7, username: "manager" },
      { gtin13: "2000000000011", fieldChanged: "locationId", valueBefore: String(S), valueAfter: String(T), changeType: "manual", userId: 7, username: "manager" },
      { gtin13: "2000000000012", fieldChanged: "backstockLocationId", valueBefore: String(S), valueAfter: null, changeType: "side_effect", userId: 7, username: "manager" },
    ]);
    expect(inventoryChangeTypeEnum).toEqual(expect.arrayContaining((await moveLog()).map((row) => row.changeType)));
    expect(await db.orgItem.findMany({ where: { orgId: TEST_ORG_ID }, select: { locationId: true, backstockLocationId: true } }))
      .toEqual([{ locationId: T, backstockLocationId: null }, { locationId: T, backstockLocationId: null }]);
  });

  it("moves and logs an item placed at the source just before the move's transaction", async () => {
    const { S, T } = await twoLocations();
    const racing = new Proxy(db, {
      get(target, key, receiver) {
        if (key !== "$transaction") return Reflect.get(target, key, receiver);
        return async (fn: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
          await db.orgItem.create({ data: { orgId: TEST_ORG_ID, gtin13: "2000000000021", locationId: S } });
          return db.$transaction(fn);
        };
      },
    });

    await createLocationService({ locationRepo: createLocationRepository(db), db: racing }).reassignLocation(S, T, TEST_ORG_ID, 7);

    expect(await db.orgItem.findUnique({ where: { orgGtin: { orgId: TEST_ORG_ID, gtin13: "2000000000021" } } })).toMatchObject({ locationId: T });
    expect(await moveLog()).toMatchObject([{ gtin13: "2000000000021", fieldChanged: "locationId", valueBefore: String(S), valueAfter: String(T) }]);
  });
});

// ── InventoryService ──────────────────────────────────────────────────────────

describeDb("InventoryService", () => {
  it("creates an org item and logs the initial quantities", async () => {
    const svc = makeInventoryService();
    const item = await svc.createItem(
      TEST_ORG_ID,
      { gtin13: "1000000000001", existingQuantity: 10, desiredQuantity: 20 },
      1,
    );
    expect(item).not.toBeNull();
    expect(item?.existingQuantity).toBe(10);
    expect(item?.desiredQuantity).toBe(20);
  });

  it("throws 409 creating a duplicate org item", async () => {
    const svc = makeInventoryService();
    await svc.createItem(TEST_ORG_ID, { gtin13: "1000000000002" }, 1);
    await expect(svc.createItem(TEST_ORG_ID, { gtin13: "1000000000002" }, 1)).rejects.toMatchObject({
      status: 409,
    });
  });

  it("same gtin13 in different orgs is allowed", async () => {
    const svc = makeInventoryService();
    await svc.createItem(TEST_ORG_ID, { gtin13: "1000000000003" }, 1);
    const item2 = await svc.createItem(TEST_ORG_ID_2, { gtin13: "1000000000003" }, 2);
    expect(item2?.orgId).toBe(TEST_ORG_ID_2);
  });

  it("updates existing quantity and logs the change", async () => {
    const svc = makeInventoryService();
    await svc.createItem(TEST_ORG_ID, { gtin13: "1000000000004", existingQuantity: 5 }, 1);
    const updated = await svc.updateItem(TEST_ORG_ID, "1000000000004", { existingQuantity: 15, expectedQuantity: 5 }, 1);
    expect(updated?.existingQuantity).toBe(15);
    const log = await db.inventoryLog.findFirst({ where: { gtin13: "1000000000004", valueBefore: "5" } });
    expect(log).toMatchObject({ fieldChanged: "existingQuantity", valueAfter: "15", changeType: "manual" });
  });

  it("refuses a count whose expected quantity is stale and leaves stock unchanged", async () => {
    const svc = makeInventoryService();
    await svc.createItem(TEST_ORG_ID, { gtin13: "1000000000008", existingQuantity: 5 }, 1);
    await svc.applyQtyChange(TEST_ORG_ID, "1000000000008", 2, { userId: null, changeType: "received", receiptId: "r-8" });
    await expect(
      svc.updateItem(TEST_ORG_ID, "1000000000008", { existingQuantity: 3, desiredQuantity: 9, expectedQuantity: 5, expectedDesiredQuantity: 0 }, 1),
    ).rejects.toMatchObject({ status: 409, message: "Stock changed since you loaded this page; recount." });
    const item = await svc.getItem(TEST_ORG_ID, "1000000000008");
    expect(item).toMatchObject({ existingQuantity: 7, desiredQuantity: 0 });
    expect(await db.inventoryLog.count({ where: { gtin13: "1000000000008", changeType: "manual", valueBefore: { not: null } } })).toBe(0);
  });

  it("requires the expected quantity with a count", async () => {
    const svc = makeInventoryService();
    await svc.createItem(TEST_ORG_ID, { gtin13: "1000000000009", existingQuantity: 5 }, 1);
    await expect(svc.updateItem(TEST_ORG_ID, "1000000000009", { existingQuantity: 3 }, 1)).rejects.toMatchObject({
      status: 400,
    });
  });

  it("refuses a stale desired quantity or location and leaves the other manager's value", async () => {
    const svc = makeInventoryService();
    const location = await db.location.create({ data: { orgId: TEST_ORG_ID, name: "Stale bin" } });
    await svc.createItem(TEST_ORG_ID, { gtin13: "1000000000010", desiredQuantity: 6, locationId: location.id }, 1);
    const stale = /changed since you loaded/;

    await expect(svc.updateItem(TEST_ORG_ID, "1000000000010", { desiredQuantity: 9, expectedDesiredQuantity: 4 }, 1))
      .rejects.toMatchObject({ status: 409, message: expect.stringMatching(stale) });
    await expect(svc.updateItem(TEST_ORG_ID, "1000000000010", { locationId: null, expectedLocationId: null }, 1))
      .rejects.toMatchObject({ status: 409, message: expect.stringMatching(stale) });
    await expect(svc.updateItem(TEST_ORG_ID, "1000000000010", { backstockLocationId: location.id, expectedBackstockLocationId: location.id }, 1))
      .rejects.toMatchObject({ status: 409, message: expect.stringMatching(stale) });

    expect(await svc.getItem(TEST_ORG_ID, "1000000000010")).toMatchObject({ desiredQuantity: 6, locationId: location.id, backstockLocationId: null });
  });

  it("writes a field whose expected value matches, leaving fields not sent", async () => {
    const svc = makeInventoryService();
    const location = await db.location.create({ data: { orgId: TEST_ORG_ID, name: "Current bin" } });
    await svc.createItem(TEST_ORG_ID, { gtin13: "1000000000011", desiredQuantity: 6, locationId: location.id }, 1);

    const updated = await svc.updateItem(TEST_ORG_ID, "1000000000011", { desiredQuantity: 9, expectedDesiredQuantity: 6 }, 1);

    expect(updated).toMatchObject({ desiredQuantity: 9, locationId: location.id });
  });

  it("requires the expected value with each field written", async () => {
    const svc = makeInventoryService();
    await svc.createItem(TEST_ORG_ID, { gtin13: "1000000000012" }, 1);
    await expect(svc.updateItem(TEST_ORG_ID, "1000000000012", { desiredQuantity: 3 }, 1)).rejects.toMatchObject({ status: 400 });
    await expect(svc.updateItem(TEST_ORG_ID, "1000000000012", { locationId: null }, 1)).rejects.toMatchObject({ status: 400 });
  });

  it("refuses another org's location on create, for both fields, and saves nothing", async () => {
    const svc = makeInventoryService();
    const foreign = await db.location.create({ data: { orgId: TEST_ORG_ID_2, name: "Other org bin" } });
    const refused = { status: 404, message: "Location not found" };
    await expect(svc.createItem(TEST_ORG_ID, { gtin13: "1000000000013", locationId: foreign.id }, 1)).rejects.toMatchObject(refused);
    await expect(svc.createItem(TEST_ORG_ID, { gtin13: "1000000000013", backstockLocationId: foreign.id }, 1)).rejects.toMatchObject(refused);
    expect(await db.orgItem.findFirst({ where: { orgId: TEST_ORG_ID, gtin13: "1000000000013" } })).toBeNull();
    expect(await db.inventoryLog.count({ where: { orgId: TEST_ORG_ID, gtin13: "1000000000013" } })).toBe(0);
  });

  it("refuses another org's location on update, for both fields, and leaves the item unchanged", async () => {
    const svc = makeInventoryService();
    const own = await db.location.create({ data: { orgId: TEST_ORG_ID, name: "Own bin" } });
    const foreign = await db.location.create({ data: { orgId: TEST_ORG_ID_2, name: "Other org bin" } });
    await svc.createItem(TEST_ORG_ID, { gtin13: "1000000000014", desiredQuantity: 2, locationId: own.id }, 1);
    const before = await db.orgItem.findFirst({ where: { orgId: TEST_ORG_ID, gtin13: "1000000000014" } });
    const logsBefore = await db.inventoryLog.count({ where: { orgId: TEST_ORG_ID, gtin13: "1000000000014" } });
    const refused = { status: 404, message: "Location not found" };

    await expect(svc.updateItem(TEST_ORG_ID, "1000000000014",
      { desiredQuantity: 5, expectedDesiredQuantity: 2, locationId: foreign.id, expectedLocationId: own.id }, 1)).rejects.toMatchObject(refused);
    await expect(svc.updateItem(TEST_ORG_ID, "1000000000014",
      { backstockLocationId: foreign.id, expectedBackstockLocationId: null }, 1)).rejects.toMatchObject(refused);

    expect(await db.orgItem.findFirst({ where: { orgId: TEST_ORG_ID, gtin13: "1000000000014" } })).toEqual(before);
    expect(await db.inventoryLog.count({ where: { orgId: TEST_ORG_ID, gtin13: "1000000000014" } })).toBe(logsBefore);
  });

  it("saves the org's own locations on create and update", async () => {
    const svc = makeInventoryService();
    const shelf = await db.location.create({ data: { orgId: TEST_ORG_ID, name: "Shelf" } });
    const backroom = await db.location.create({ data: { orgId: TEST_ORG_ID, name: "Backroom" } });
    const created = await svc.createItem(TEST_ORG_ID, { gtin13: "1000000000015", locationId: shelf.id, backstockLocationId: backroom.id }, 1);
    expect(created).toMatchObject({ locationId: shelf.id, backstockLocationId: backroom.id });
    const updated = await svc.updateItem(TEST_ORG_ID, "1000000000015",
      { locationId: backroom.id, expectedLocationId: shelf.id, backstockLocationId: null, expectedBackstockLocationId: backroom.id }, 1);
    expect(updated).toMatchObject({ locationId: backroom.id, backstockLocationId: null });
  });

  it("refuses a new item whose backstock is its location, and saves nothing", async () => {
    const svc = makeInventoryService();
    const location = await db.location.create({ data: { orgId: TEST_ORG_ID, name: "Create bin" } });
    await expect(svc.createItem(TEST_ORG_ID, { gtin13: "1000000000018", locationId: location.id, backstockLocationId: location.id }, 1))
      .rejects.toMatchObject({ status: 400, message: "Backstock location can't be the same as the location." });
    expect(await svc.getItem(TEST_ORG_ID, "1000000000018")).toBeNull();
    expect(await db.inventoryLog.count({ where: { gtin13: "1000000000018" } })).toBe(0);
  });

  it("refuses an update that makes backstock the location, sent together or against the stored other, and leaves the item", async () => {
    const svc = makeInventoryService();
    const shelf = await db.location.create({ data: { orgId: TEST_ORG_ID, name: "Shelf" } });
    const back = await db.location.create({ data: { orgId: TEST_ORG_ID, name: "Back room" } });
    await svc.createItem(TEST_ORG_ID, { gtin13: "1000000000019", locationId: shelf.id, backstockLocationId: back.id }, 1);
    const logsBefore = await db.inventoryLog.count({ where: { gtin13: "1000000000019" } });

    await expect(svc.updateItem(TEST_ORG_ID, "1000000000019", {
      locationId: back.id, expectedLocationId: shelf.id, backstockLocationId: back.id, expectedBackstockLocationId: back.id,
    }, 1)).rejects.toMatchObject({ status: 400 });
    await expect(svc.updateItem(TEST_ORG_ID, "1000000000019", { backstockLocationId: shelf.id, expectedBackstockLocationId: back.id }, 1))
      .rejects.toMatchObject({ status: 400 });
    await expect(svc.updateItem(TEST_ORG_ID, "1000000000019", { locationId: back.id, expectedLocationId: shelf.id }, 1))
      .rejects.toMatchObject({ status: 400 });

    expect(await svc.getItem(TEST_ORG_ID, "1000000000019")).toMatchObject({ locationId: shelf.id, backstockLocationId: back.id });
    expect(await db.inventoryLog.count({ where: { gtin13: "1000000000019" } })).toBe(logsBefore);
  });

  it("saves a quantities-only update to an item that already holds one location in both fields", async () => {
    const svc = makeInventoryService();
    const location = await db.location.create({ data: { orgId: TEST_ORG_ID, name: "Shared bin" } });
    await db.orgItem.create({ data: { orgId: TEST_ORG_ID, gtin13: "1000000000020", existingQuantity: 2, desiredQuantity: 4, locationId: location.id, backstockLocationId: location.id } });

    const updated = await svc.updateItem(TEST_ORG_ID, "1000000000020", { existingQuantity: 3, expectedQuantity: 2, desiredQuantity: 5, expectedDesiredQuantity: 4 }, 1);

    expect(updated).toMatchObject({ existingQuantity: 3, desiredQuantity: 5, locationId: location.id, backstockLocationId: location.id });
  });

  it("logs a new item's location and backstock location with its actor", async () => {
    const svc = makeInventoryService();
    const shelf = await db.location.create({ data: { orgId: TEST_ORG_ID, name: "New shelf" } });
    const back = await db.location.create({ data: { orgId: TEST_ORG_ID, name: "New back room" } });
    await svc.createItem(TEST_ORG_ID, { gtin13: "1000000000021", locationId: shelf.id, backstockLocationId: back.id }, 7, "manager");

    const logs = await db.inventoryLog.findMany({ where: { gtin13: "1000000000021", fieldChanged: { in: ["locationId", "backstockLocationId"] } } });
    expect(logs).toHaveLength(2);
    expect(logs).toEqual(expect.arrayContaining([
      expect.objectContaining({ fieldChanged: "locationId", valueBefore: null, valueAfter: String(shelf.id), userId: 7, username: "manager", changeType: "manual" }),
      expect.objectContaining({ fieldChanged: "backstockLocationId", valueBefore: null, valueAfter: String(back.id), userId: 7, username: "manager", changeType: "manual" }),
    ]));
  });

  it("logs no location for a new item without one", async () => {
    const svc = makeInventoryService();
    await svc.createItem(TEST_ORG_ID, { gtin13: "1000000000022" }, 1);
    expect(await db.inventoryLog.count({ where: { gtin13: "1000000000022", fieldChanged: { in: ["locationId", "backstockLocationId"] } } })).toBe(0);
  });

  it("throws 404 updating a non-existent item", async () => {
    const svc = makeInventoryService();
    await expect(svc.updateItem(TEST_ORG_ID, "9999999999999", { desiredQuantity: 1, expectedDesiredQuantity: 0 }, 1)).rejects.toMatchObject({
      status: 404,
    });
  });

  it("deletes an org item and logs the removed row with its actor", async () => {
    const svc = makeInventoryService();
    await svc.createItem(TEST_ORG_ID, { gtin13: "1000000000005", existingQuantity: 4, desiredQuantity: 6 }, 1);
    await svc.deleteItem(TEST_ORG_ID, "1000000000005", 42, "manager");
    expect(await svc.getItem(TEST_ORG_ID, "1000000000005")).toBeNull();

    const log = await db.inventoryLog.findFirst({ where: { gtin13: "1000000000005", fieldChanged: "deleted" } });
    expect(log).toMatchObject({ orgId: TEST_ORG_ID, userId: 42, username: "manager", valueAfter: null });
    expect(JSON.parse(log?.valueBefore ?? "{}")).toMatchObject({ existingQuantity: 4, desiredQuantity: 6 });
  });

  it("throws 404 deleting a non-existent item", async () => {
    const svc = makeInventoryService();
    await expect(svc.deleteItem(TEST_ORG_ID, "9999999999998", 1)).rejects.toMatchObject({
      status: 404,
    });
  });

  it("applyQtyChange creates item if not present", async () => {
    const svc = makeInventoryService();
    const newQty = await svc.applyQtyChange(TEST_ORG_ID, "1000000000006", 7, {
      userId: 1,
      changeType: "received",
      receiptId: "r-001",
    });
    expect(newQty).toBe(7);
    const item = await svc.getItem(TEST_ORG_ID, "1000000000006");
    expect(item?.existingQuantity).toBe(7);
  });

  it("applyQtyChange accumulates on existing item", async () => {
    const svc = makeInventoryService();
    await svc.createItem(TEST_ORG_ID, { gtin13: "1000000000007", existingQuantity: 10 }, 1);
    const newQty = await svc.applyQtyChange(TEST_ORG_ID, "1000000000007", 5, {
      userId: null,
      changeType: "automatic",
      receiptId: null,
    });
    expect(newQty).toBe(15);
  });
});

// ── ReceiveQueueService ───────────────────────────────────────────────────────

describeDb("ReceiveQueueService", () => {
  async function seedQueueItem(orgId = TEST_ORG_ID, fulfilled = false) {
    const repo = createReceiveQueueRepository(db);
    return repo.create({
      orgId,
      gtin13: `rq-${Date.now()}-${Math.random()}`,
      quantity: 3,
      receiptId: `receipt-${Date.now()}`,
      lineItemId: 1,
      queuedAt: new Date(),
      fulfilledAt: fulfilled ? new Date() : null,
    });
  }

  it("listQueue excludes fulfilled items by default", async () => {
    const svc = makeReceiveQueueService();
    await seedQueueItem(TEST_ORG_ID, false);
    await seedQueueItem(TEST_ORG_ID, true);
    const list = await svc.listQueue(TEST_ORG_ID);
    expect(list.every((i) => i.fulfilledAt === null)).toBe(true);
    expect(list).toHaveLength(1);
  });

  it("listQueue includes fulfilled when flag set", async () => {
    const svc = makeReceiveQueueService();
    await seedQueueItem(TEST_ORG_ID, false);
    await seedQueueItem(TEST_ORG_ID, true);
    const list = await svc.listQueue(TEST_ORG_ID, true);
    expect(list).toHaveLength(2);
  });

  it("fulfill marks item fulfilled and updates inventory", async () => {
    const svc = makeReceiveQueueService();
    const item = await seedQueueItem();
    const fulfilled = await svc.fulfill(item.id, TEST_ORG_ID, 1);
    expect(fulfilled.fulfilledAt).not.toBeNull();

    const invSvc = makeInventoryService();
    const invItem = await invSvc.getItem(TEST_ORG_ID, item.gtin13);
    expect(invItem?.existingQuantity).toBe(item.quantity);
  });

  it("throws 409 fulfilling an already-fulfilled item", async () => {
    const svc = makeReceiveQueueService();
    const item = await seedQueueItem(TEST_ORG_ID, true);
    await expect(svc.fulfill(item.id, TEST_ORG_ID, 1)).rejects.toMatchObject({
      status: 409,
    });
  });

  it("throws 404 fulfilling an item from another org", async () => {
    const svc = makeReceiveQueueService();
    const item = await seedQueueItem(TEST_ORG_ID_2);
    await expect(svc.fulfill(item.id, TEST_ORG_ID, 1)).rejects.toMatchObject({
      status: 404,
    });
  });

  it("cancel keeps the line, stamped with its actor and reason, and logs it", async () => {
    const svc = makeReceiveQueueService();
    const item = await seedQueueItem();
    await svc.cancel(item.id, TEST_ORG_ID, 42, "  Supplier discontinued it ", "manager");

    expect(await svc.listQueue(TEST_ORG_ID)).toHaveLength(0);
    const kept = (await svc.listQueue(TEST_ORG_ID, true)).find((i) => i.id === item.id);
    expect(kept).toMatchObject({ cancelledBy: 42, cancelledByUsername: "manager", cancelReason: "Supplier discontinued it", fulfilledAt: null });
    expect(kept?.cancelledAt).not.toBeNull();
    expect(await db.inventoryLog.findFirst({ where: { gtin13: item.gtin13 } })).toMatchObject({
      userId: 42, username: "manager", fieldChanged: "receiveQueue", valueBefore: "3", valueAfter: "cancelled: Supplier discontinued it",
    });
  });

  it("a cancelled line cannot be fulfilled or cancelled again", async () => {
    const svc = makeReceiveQueueService();
    const item = await seedQueueItem();
    await svc.cancel(item.id, TEST_ORG_ID, 1, "Ordered twice");
    await expect(svc.fulfill(item.id, TEST_ORG_ID, 1)).rejects.toMatchObject({ status: 409 });
    await expect(svc.cancel(item.id, TEST_ORG_ID, 1, "Ordered twice")).rejects.toMatchObject({ status: 409 });
    expect(await db.orgItem.count({ where: { gtin13: item.gtin13 } })).toBe(0);
  });

  it("throws 409 cancelling a fulfilled item", async () => {
    const svc = makeReceiveQueueService();
    const item = await seedQueueItem(TEST_ORG_ID, true);
    await expect(svc.cancel(item.id, TEST_ORG_ID, 1, "Ordered twice")).rejects.toMatchObject({
      status: 409,
    });
  });

  it("throws 404 cancelling a non-existent item", async () => {
    const svc = makeReceiveQueueService();
    await expect(svc.cancel(9999, TEST_ORG_ID, 1, "Ordered twice")).rejects.toMatchObject({
      status: 404,
    });
  });

  it("refuses a blank reason and leaves the line open and unlogged", async () => {
    const svc = makeReceiveQueueService();
    const item = await seedQueueItem();
    await expect(svc.cancel(item.id, TEST_ORG_ID, 1, "   ")).rejects.toMatchObject({ status: 400 });
    expect(await svc.listQueue(TEST_ORG_ID)).toHaveLength(1);
    expect(await db.inventoryLog.count({ where: { gtin13: item.gtin13 } })).toBe(0);
  });

  it("openBackordersByReceipt counts only this org's open lines when another org shares the receipt id", async () => {
    const svc = makeReceiveQueueService();
    const line = (orgId: string, lineItemId: number) =>
      createReceiveQueueRepository(db).create({
        orgId, gtin13: `rq-shared-${lineItemId}`, quantity: 1, receiptId: "shared-receipt", lineItemId, queuedAt: new Date(), fulfilledAt: null,
      });
    await line(TEST_ORG_ID, 1);
    await line(TEST_ORG_ID_2, 2);
    await line(TEST_ORG_ID_2, 3);

    expect(await svc.openBackordersByReceipt(TEST_ORG_ID, ["shared-receipt"])).toEqual(new Map([["shared-receipt", 1]]));
    expect(await svc.openBackordersByReceipt(TEST_ORG_ID_2, ["shared-receipt"])).toEqual(new Map([["shared-receipt", 2]]));
  });
});
