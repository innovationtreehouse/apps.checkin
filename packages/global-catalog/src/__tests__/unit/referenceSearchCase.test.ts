/** The learned-reference search finds text in any case. Real Postgres; describeDb skips without one. */
import { beforeEach, expect, it } from "vitest";
import { describeDb, resetDb } from "../helpers/db";
import { prisma } from "../../db";
import { list } from "../../routes/itemReferences";

const GTIN = "0011111111116";
const OTHER = "0022222222223";

beforeEach(resetDb);

describeDb("searching learned references", () => {
  it.each([
    ["manufacturer", "aCME"],
    ["retailer", "yard SHOP"],
    ["part number", "ab-12x"],
    ["description, stored in lower case", "Blue Bolt"],
    ["item name", "HEX bolt"],
  ])("matches the %s in any case", async (_label, q) => {
    const { id: categoryId } = await prisma.category.create({ data: { name: "Tools", letter: "T" } });
    const { id: subcategoryId } = await prisma.subcategory.create({ data: { name: "Hand", number: 1, categoryId } });
    await prisma.item.create({ data: { gtin13: GTIN, name: "Hex Bolt", categoryId, subcategoryId, sequence: 1, usageBehavior: "Durable" } });
    await prisma.item.create({ data: { gtin13: OTHER, name: "Drill", categoryId, subcategoryId, sequence: 2, usageBehavior: "Durable" } });
    await prisma.itemReference.create({
      data: { gtin13: GTIN, manufacturer: "Acme", retailer: "Yard Shop", partNumber: "AB-12X", descriptionNormalized: "blue bolt" },
    });
    await prisma.itemReference.create({ data: { gtin13: OTHER, manufacturer: "Other" } });

    const { ItemReference } = await list({ req: new Request(`http://test/?q=${encodeURIComponent(q)}`), params: {} });
    expect(ItemReference).toMatchObject([{ manufacturer: "Acme" }]);
  });
});
