import { beforeAll, beforeEach, expect, it } from "vitest";
import { describeDb, resetDb } from "../helpers/db";
import { initDb, prisma } from "../../db";
import type { Prisma } from "../../generated/prisma/client";
import { configureCatalog } from "../../runtime";
import { archive, create, list, unarchive, update } from "../../routes/itemReferences";
import { checkReferences } from "../../services/referenceMatchingService";
import type { CatalogRouteCtx } from "../../contract";

const DRILL = "0011111111116";
const HAMMER = "0022222222223";
const MANAGER = { id: 7, name: "Morgan Manager" };
const STAMPED = { updatedByUserId: MANAGER.id, updatedByUsername: MANAGER.name };

const write = (body: object, id?: number | string): CatalogRouteCtx => ({
  req: new Request("http://test/api/catalog/item-references", { method: "POST", body: JSON.stringify(body) }),
  params: id === undefined ? {} : { id: String(id) },
});
const partNumbers = async (search = "") => {
  const bag = await list({ req: new Request(`http://test/api/catalog/item-references?${search}`), params: {} });
  return (bag.ItemReference as { partNumber: string | null }[]).map((r) => r.partNumber);
};
const addRef = (data: Prisma.ItemReferenceUncheckedCreateInput) => prisma.itemReference.create({ data });
const stored = (id: number) => prisma.itemReference.findUniqueOrThrow({ where: { id } });

beforeAll(async () => {
  await initDb();
  configureCatalog({
    auth: { getPrincipal: async () => MANAGER },
    org: async () => ({ id: "org-1", name: "Org One" }),
  });
});

beforeEach(async () => {
  await resetDb();
  const category = await prisma.category.create({ data: { name: "Tools", letter: "T" } });
  const sub = await prisma.subcategory.create({ data: { name: "Hand", number: 1, categoryId: category.id } });
  for (const [i, [gtin13, name]] of [[DRILL, "drill"], [HAMMER, "hammer"]].entries()) {
    await prisma.item.create({ data: { gtin13, name, categoryId: category.id, subcategoryId: sub.id, sequence: i + 1, usageBehavior: "Durable" } });
  }
});

describeDb("listing references", () => {
  beforeEach(async () => {
    await addRef({ gtin13: HAMMER, partNumber: "p-1", manufacturer: "bosch", retailer: "zed supply" });
    await addRef({ gtin13: DRILL, partNumber: "p-2", manufacturer: "acme", retailer: "yard shop", descriptionNormalized: "cordless 18v" });
    await addRef({ gtin13: DRILL, partNumber: "p-3", manufacturer: "corvid", retailer: "alpha store" });
    await addRef({ gtin13: DRILL, partNumber: "p-old", manufacturer: "dormant", retailer: "gone store", archivedAt: new Date() });
  });

  it("for one item returns only that item's active references", async () => {
    expect(await partNumbers(`gtin13=${DRILL}`)).toEqual(["p-2", "p-3"]);
  });

  it("carries each reference's item name", async () => {
    const bag = await list({ req: new Request("http://test/?q=bosch"), params: {} });
    expect(bag.ItemReference).toMatchObject([{ gtin13: HAMMER, item: { name: "hammer" } }]);
  });

  it("leaves archived references out unless asked for", async () => {
    expect(await partNumbers()).toEqual(["p-2", "p-1", "p-3"]);
    expect(await partNumbers("showArchived=true")).toEqual(["p-2", "p-1", "p-3", "p-old"]);
  });

  it.each([
    ["manufacturer", "bosch", ["p-1"]],
    ["retailer", "yard", ["p-2"]],
    ["part number", "p-3", ["p-3"]],
    ["description", "18v", ["p-2"]],
    ["item name", "hamm", ["p-1"]],
    ["GTIN", "2222222", ["p-1"]],
    ["nothing", "no such part", []],
    ["an archived reference only", "dormant", []],
  ])("search matches on %s", async (_label, q, expected) => {
    expect(await partNumbers(`q=${encodeURIComponent(q)}`)).toEqual(expected);
  });

  it("sorts by manufacturer, retailer or item, either way", async () => {
    expect(await partNumbers("sortDir=desc")).toEqual(["p-3", "p-1", "p-2"]);
    expect(await partNumbers("sortBy=retailer")).toEqual(["p-3", "p-2", "p-1"]);
    expect(await partNumbers("sortBy=item")).toEqual(["p-2", "p-3", "p-1"]);
    expect(await partNumbers("sortBy=item&sortDir=desc")).toEqual(["p-1", "p-2", "p-3"]);
  });

  it("returns one page at a time", async () => {
    expect(await partNumbers("limit=2")).toEqual(["p-2", "p-1"]);
    expect(await partNumbers("limit=2&page=2")).toEqual(["p-3"]);
  });
});

describeDb("adding a reference", () => {
  it("stores trimmed fields and a normalized description, and records who added it", async () => {
    await create(write({
      gtin13: DRILL, partNumber: "  P-9 ", description: "  Cordless   DRILL ", manufacturer: " Acme ", retailer: " ", url: " https://example.com/p-9 ",
    }));

    expect(await prisma.itemReference.findMany()).toMatchObject([{
      gtin13: DRILL, partNumber: "P-9", descriptionNormalized: "cordless drill", manufacturer: "Acme", retailer: null,
      url: "https://example.com/p-9", conversionFactor: 1, conversionVersion: 1, archivedAt: null,
      createdByUserId: MANAGER.id, createdByUsername: MANAGER.name, ...STAMPED,
    }]);
  });

  it("refuses a reference with nothing to match on", async () => {
    await expect(create(write({ gtin13: DRILL }))).rejects.toMatchObject({ status: 400 });
    await expect(create(write({ gtin13: DRILL, partNumber: "  ", manufacturer: "" }))).rejects.toMatchObject({ status: 400 });
    expect(await prisma.itemReference.count()).toBe(0);
  });

  it.each([
    ["retailer + part number", { retailer: "Yard", partNumber: "P-1" }],
    ["manufacturer + part number", { manufacturer: "Acme", partNumber: "P-1" }],
  ])("refuses a %s another item holds, naming that item", async (key, fields) => {
    await addRef({ gtin13: HAMMER, ...fields });
    await expect(create(write({ gtin13: DRILL, ...fields }))).rejects.toMatchObject({
      status: 409,
      message: `Auto-reference conflict with "hammer" (same ${key})`,
    });
    expect(await prisma.itemReference.count()).toBe(1);
  });

  it("refuses a manufacturer + description another item holds, however it is spaced or cased", async () => {
    await addRef({ gtin13: HAMMER, manufacturer: "Acme", descriptionNormalized: "claw hammer" });
    await expect(create(write({ gtin13: DRILL, manufacturer: "Acme", description: " Claw  HAMMER" }))).rejects.toMatchObject({
      status: 409,
      message: 'Auto-reference conflict with "hammer" (same manufacturer + description)',
    });
    expect(await prisma.itemReference.count()).toBe(1);
  });
});

describeDb("editing a reference", () => {
  it("replaces every field, clearing the ones left out, and records who edited it", async () => {
    const { id } = await addRef({ gtin13: DRILL, partNumber: "P-1", manufacturer: "Acme", retailer: "Yard", url: "https://example.com/old", createdByUserId: 1 });

    await update(write({ manufacturer: "Bosch", description: "Hammer  DRILL" }, id));

    expect(await stored(id)).toMatchObject({
      gtin13: DRILL, partNumber: null, manufacturer: "Bosch", retailer: null, url: null, descriptionNormalized: "hammer drill",
      createdByUserId: 1, ...STAMPED,
    });
  });

  it("refuses a part another item holds and leaves the reference as it was", async () => {
    await addRef({ gtin13: HAMMER, partNumber: "P-1", retailer: "Yard" });
    const { id } = await addRef({ gtin13: DRILL, partNumber: "P-2", retailer: "Yard" });
    await expect(update(write({ partNumber: "P-1", retailer: "Yard" }, id))).rejects.toMatchObject({ status: 409 });
    expect((await stored(id)).partNumber).toBe("P-2");
  });

  it("refuses emptying a reference, an unknown one, and a malformed id", async () => {
    const { id } = await addRef({ gtin13: DRILL, partNumber: "P-1", retailer: "Yard" });
    await expect(update(write({ partNumber: " " }, id))).rejects.toMatchObject({ status: 400 });
    await expect(update(write({ partNumber: "P-2" }, id + 1))).rejects.toMatchObject({ status: 404 });
    await expect(update(write({ partNumber: "P-2" }, "abc"))).rejects.toMatchObject({ status: 400 });
    expect((await stored(id)).partNumber).toBe("P-1");
  });
});

describeDb("archiving and unarchiving a reference", () => {
  const PART = { partNumber: "P-1", manufacturer: "Acme" };
  const holder = async () => (await checkReferences(PART)).mfr_part.gtin13;

  it("frees its part number for another item, and records who archived it", async () => {
    const { id } = await addRef({ gtin13: DRILL, ...PART });
    expect(await holder()).toBe(DRILL);

    await archive(write({}, id));

    expect(await stored(id)).toMatchObject({ archivedAt: expect.any(Date), ...STAMPED });
    expect(await holder()).toBeNull();
    await create(write({ gtin13: HAMMER, ...PART }));
    expect(await holder()).toBe(HAMMER);
  });

  it("unarchiving makes it match again, and records who did it", async () => {
    const { id } = await addRef({ gtin13: DRILL, ...PART, archivedAt: new Date() });
    await unarchive(write({}, id));
    expect(await stored(id)).toMatchObject({ archivedAt: null, ...STAMPED });
    expect(await holder()).toBe(DRILL);
  });

  it("refuses unarchiving once another item holds its part number", async () => {
    const { id } = await addRef({ gtin13: DRILL, ...PART, archivedAt: new Date() });
    await addRef({ gtin13: HAMMER, ...PART });
    await expect(unarchive(write({}, id))).rejects.toMatchObject({ status: 409 });
    expect((await stored(id)).archivedAt).not.toBeNull();
    expect(await holder()).toBe(HAMMER);
  });

  it("refuses an unknown reference", async () => {
    await expect(archive(write({}, 999_999))).rejects.toMatchObject({ status: 404 });
    await expect(unarchive(write({}, 999_999))).rejects.toMatchObject({ status: 404 });
  });
});
