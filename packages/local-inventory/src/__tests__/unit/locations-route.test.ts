/** The location routes: what each write stores and logs, and what it refuses. Real Postgres; describeDb skips without one. */
import { beforeEach, expect, it } from "vitest";
import type { InventoryRouteCtx } from "../../contract";
import { db } from "../../lib/db/index";
import { create, list, reassign, remove, update } from "../../routes/locations";
import { configureLocalInventory } from "../../runtime";
import { describeDb } from "../helpers/db";
import { TEST_ORG_ID, TEST_ORG_ID_2 } from "../helpers/seed";
import { setupIntegrationDb } from "../helpers/setup";

setupIntegrationDb();

const MANAGER = { id: 7, name: "Morgan Manager" };
const LOGGED_BY = { orgId: TEST_ORG_ID, userId: MANAGER.id, username: MANAGER.name };
const [ITEM_1, ITEM_2, ITEM_3] = ["0000000000017", "0000000000024", "0000000000031"];

const ctx = (body: object = {}, id?: number): InventoryRouteCtx => ({
  req: new Request("http://test/api/inventory/locations", { method: "POST", body: JSON.stringify(body) }),
  params: id === undefined ? {} : { id: String(id) },
});
const addLocation = async (name: string, orgId = TEST_ORG_ID) => (await db.location.create({ data: { orgId, name } })).id;
const addItem = (gtin13: string, at: { locationId?: number; backstockLocationId?: number }) =>
  db.orgItem.create({ data: { orgId: TEST_ORG_ID, gtin13, ...at } });
const nameOf = async (id: number) => (await db.location.findUnique({ where: { id } }))?.name;

describeDb("location routes", () => {
  beforeEach(() => {
    configureLocalInventory({
      auth: { getPrincipal: async () => MANAGER },
      org: async () => ({ id: TEST_ORG_ID, name: "Org One" }),
    });
  });

  it("lists this org's locations by name, with how many items each holds", async () => {
    const shelf = await addLocation("Shelf");
    const bin = await addLocation("Bin");
    await addLocation("Another org's shelf", TEST_ORG_ID_2);
    await addItem(ITEM_1, { locationId: shelf, backstockLocationId: bin });
    await addItem(ITEM_2, { locationId: shelf });

    const { Location } = await list(ctx());

    expect(Location).toHaveLength(2);
    expect(Location).toMatchObject([
      { name: "Bin", _count: { primaryItems: 0, backstockItems: 1 } },
      { name: "Shelf", _count: { primaryItems: 2, backstockItems: 0 } },
    ]);
  });

  it("creates one with a trimmed name and logs who created it", async () => {
    const { Location } = await create(ctx({ name: "  Shelf 1 " }));
    expect(Location).toMatchObject({ name: "Shelf 1", orgId: TEST_ORG_ID });
    expect(await db.locationLog.findMany()).toMatchObject([{ ...LOGGED_BY, eventType: "created", nameAfter: "Shelf 1" }]);
  });

  it("renames one and logs both names", async () => {
    const id = await addLocation("Shelf");
    await update(ctx({ name: "Shelf 1" }, id));
    expect(await nameOf(id)).toBe("Shelf 1");
    expect(await db.locationLog.findMany()).toMatchObject([
      { ...LOGGED_BY, locationId: id, eventType: "updated", nameBefore: "Shelf", nameAfter: "Shelf 1" },
    ]);
  });

  it("refuses a blank name", async () => {
    const id = await addLocation("Shelf");
    await expect(create(ctx({ name: "   " }))).rejects.toMatchObject({ status: 400, message: "name is required" });
    await expect(update(ctx({ name: "" }, id))).rejects.toMatchObject({ status: 400 });
    expect(await db.location.findMany()).toMatchObject([{ name: "Shelf" }]);
  });

  it("deletes an empty one and logs its name", async () => {
    const id = await addLocation("Shelf");
    await remove(ctx({}, id));
    expect(await nameOf(id)).toBeUndefined();
    expect(await db.locationLog.findMany()).toMatchObject([{ ...LOGGED_BY, locationId: id, eventType: "deleted", nameBefore: "Shelf" }]);
  });

  it.each(["locationId", "backstockLocationId"] as const)("refuses deleting one an item uses as its %s", async (field) => {
    const id = await addLocation("Shelf");
    await addItem(ITEM_1, { [field]: id });
    await expect(remove(ctx({}, id))).rejects.toMatchObject({ status: 409, message: "Location is in use and cannot be deleted" });
    expect(await nameOf(id)).toBe("Shelf");
    expect(await db.locationLog.count()).toBe(0);
  });

  it("moves every item off one onto another, after which it can be deleted", async () => {
    const from = await addLocation("Shelf");
    const to = await addLocation("Bin");
    await addItem(ITEM_1, { locationId: from });
    await addItem(ITEM_2, { backstockLocationId: from });
    await addItem(ITEM_3, { locationId: to, backstockLocationId: from });

    await reassign(ctx({ targetLocationId: to }, from));

    expect(await db.orgItem.findMany({ orderBy: { gtin13: "asc" } })).toMatchObject([
      { locationId: to, backstockLocationId: null },
      { locationId: null, backstockLocationId: to },
      { locationId: to, backstockLocationId: null },
    ]);
    expect(await db.locationLog.findMany()).toMatchObject([
      { ...LOGGED_BY, locationId: from, eventType: "reassigned", nameBefore: "Shelf", nameAfter: "Bin" },
    ]);
    await remove(ctx({}, from));
    expect(await nameOf(from)).toBeUndefined();
  });

  it("refuses a move with no target, or onto another org's location", async () => {
    const from = await addLocation("Shelf");
    const theirs = await addLocation("Theirs", TEST_ORG_ID_2);
    await addItem(ITEM_1, { locationId: from });
    await expect(reassign(ctx({}, from))).rejects.toMatchObject({ status: 400 });
    await expect(reassign(ctx({ targetLocationId: theirs }, from))).rejects.toMatchObject({ status: 404 });
    expect(await db.orgItem.findFirst({ where: { gtin13: ITEM_1 } })).toMatchObject({ locationId: from });
  });

  it("answers 404 for another org's location and changes nothing", async () => {
    const mine = await addLocation("Mine");
    const theirs = await addLocation("Theirs", TEST_ORG_ID_2);
    await expect(update(ctx({ name: "Taken" }, theirs))).rejects.toMatchObject({ status: 404 });
    await expect(remove(ctx({}, theirs))).rejects.toMatchObject({ status: 404 });
    await expect(reassign(ctx({ targetLocationId: mine }, theirs))).rejects.toMatchObject({ status: 404 });
    expect(await nameOf(theirs)).toBe("Theirs");
  });
});
