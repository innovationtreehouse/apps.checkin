import { beforeAll, beforeEach, expect, it } from "vitest";
import { describeDb, resetDb } from "../helpers/db";
import { db, initDb, prisma } from "../../db";
import { configureCatalog } from "../../runtime";
import { archive, unarchive, update } from "../../routes/itemReferences";
import { assertNoReferenceConflict, checkReferences, lookupMany } from "../../services/referenceMatchingService";
import { createItem } from "../../services/itemService";

const call = (id: number, body: object = {}) => ({
  req: new Request("http://test/api/catalog/item-references", { method: "POST", body: JSON.stringify(body) }),
  params: { id: String(id) },
});

let own: string;
let other: string;

beforeAll(async () => {
  await initDb();
  configureCatalog({
    auth: { getPrincipal: async () => ({ id: 1, name: "Manager" }) },
    org: async () => ({ id: "org-1", name: "Org One" }),
  });
});

beforeEach(async () => {
  await resetDb();
  if (!process.env.CATALOG_DATABASE_URL) return;
  const { id: categoryId } = await prisma.category.create({ data: { name: "Cat", letter: "R" } });
  const { id: subcategoryId } = await prisma.subcategory.create({ data: { name: "Sub", number: 1, categoryId } });
  own = (await createItem({ name: "Own", categoryId, subcategoryId, usageBehavior: "Durable" })).gtin13;
  other = (await createItem({ name: "Other", categoryId, subcategoryId, usageBehavior: "Durable" })).gtin13;
});

describeDb("editing a reference", () => {
  it("changes its vendor fields, never its item or factor, whatever the body names", async () => {
    const { id } = await prisma.itemReference.create({
      data: { gtin13: own, partNumber: "P-1", manufacturer: "Acme", conversionFactor: 3, conversionVersion: 2 },
    });

    await update(call(id, {
      partNumber: "P-2", manufacturer: "Bolt Co", retailer: "Shop", description: "blue bolt", url: "https://example.com/p-2",
      gtin13: other, conversionFactor: 12, conversionVersion: 9,
    }));

    expect(await prisma.itemReference.findUniqueOrThrow({ where: { id } })).toMatchObject({
      partNumber: "P-2", manufacturer: "Bolt Co", retailer: "Shop", descriptionNormalized: "blue bolt", url: "https://example.com/p-2",
      gtin13: own, conversionFactor: 3, conversionVersion: 2,
    });
  });
});

describeDb("archiving a reference", () => {
  interface Key { partNumber?: string; manufacturer?: string; retailer?: string; description?: string }

  /** Whether each reader of references finds the key: a receipt line's lookup, the reference check, and another item's conflict check. */
  async function answers(key: Key) {
    const [line] = await lookupMany(key.retailer ?? "Elsewhere", [{ index: 0, ...key }]);
    const { mfr_part, retailer_part, mfr_desc } = await checkReferences(key);
    const fields = { partNumber: null, manufacturer: null, retailer: null, description: null, ...key };
    const conflict = await db.$transaction((tx) => assertNoReferenceConflict(tx, other, fields)).then(
      () => null,
      (err: { status?: number }) => err.status,
    );
    return { lookup: line.gtin13, check: [mfr_part, retailer_part, mfr_desc].some((r) => r.exists), conflict };
  }

  it.each<[string, Key]>([
    ["manufacturer and part number", { manufacturer: "Acme", partNumber: "P-1" }],
    ["retailer and part number", { retailer: "Shop", partNumber: "P-1" }],
    ["manufacturer and description", { manufacturer: "Acme", description: "blue bolt" }],
  ])("stops it answering by %s until it is unarchived", async (_name, key) => {
    const { id } = await prisma.itemReference.create({ data: { gtin13: own } });
    await update(call(id, key));
    const answering = { lookup: own, check: true, conflict: 409 };
    expect(await answers(key)).toEqual(answering);

    await archive(call(id));
    expect(await answers(key)).toEqual({ lookup: null, check: false, conflict: null });
    expect(await prisma.itemReference.findUniqueOrThrow({ where: { id } })).toMatchObject({ gtin13: own, archivedAt: expect.any(Date) });

    await unarchive(call(id));
    expect(await answers(key)).toEqual(answering);
  });
});
