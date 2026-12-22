import { beforeEach, expect, it } from "vitest";
import { describeDb, resetDb } from "../helpers/db";
import { prisma } from "../../db";
import { lookupMany } from "../../services/referenceMatchingService";

const DRILL = "0011111111116";
const HAMMER = "0022222222223";

beforeEach(resetDb);

describeDb("matching a receipt's lines to items", () => {
  it("tries the manufacturer's part first, then the store's own number, at the matched reference's factor", async () => {
    const category = await prisma.category.create({ data: { name: "Tools", letter: "T" } });
    const sub = await prisma.subcategory.create({ data: { name: "Hand", number: 1, categoryId: category.id } });
    for (const [i, gtin13] of [DRILL, HAMMER].entries()) {
      await prisma.item.create({ data: { gtin13, name: `Item ${i}`, categoryId: category.id, subcategoryId: sub.id, sequence: i + 1, usageBehavior: "Durable" } });
    }
    await prisma.itemReference.create({ data: { gtin13: DRILL, partNumber: "P-1", manufacturer: "Acme", conversionFactor: 2 } });
    const yard = await prisma.itemReference.create({ data: { gtin13: HAMMER, partNumber: "P-1", retailer: "Yard", conversionFactor: 12, conversionVersion: 3 } });

    const lines = [
      { index: 0, partNumber: "P-1", manufacturer: "Acme" },
      { index: 1, partNumber: "P-1", manufacturer: "Bosch" },
      { index: 2, partNumber: "P-1" },
      { index: 3, partNumber: "P-2" },
    ];
    expect(await lookupMany("Yard", lines)).toMatchObject([
      { index: 0, gtin13: DRILL, conversionFactor: 2 },
      { index: 1, gtin13: HAMMER, itemReferenceId: yard.id, conversionFactor: 12, conversionVersion: 3 },
      { index: 2, gtin13: HAMMER },
      { index: 3, gtin13: null, itemReferenceId: null, conversionFactor: 1, conversionVersion: 1 },
    ]);
    expect(await lookupMany("Other Shop", [{ index: 0, partNumber: "P-1" }])).toMatchObject([{ gtin13: null }]);
  });
});
