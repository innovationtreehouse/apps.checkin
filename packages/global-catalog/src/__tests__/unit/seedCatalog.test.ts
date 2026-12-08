import { beforeAll, expect, it } from "vitest";
import { describeDb, resetDb } from "../helpers/db";
import { initDb, prisma } from "../../db";
import { seedCatalog } from "../../seed";

beforeAll(async () => { await initDb(); });

describeDb("seedCatalog", () => {
  it("writes every item with a reference, and a re-run changes nothing", async () => {
    await resetDb();
    const first = await seedCatalog();
    const counts = async () => [await prisma.category.count(), await prisma.item.count(), await prisma.itemReference.count()];
    const after = await counts();
    expect(after).toEqual([3, first.size, first.size]);
    const bolt = await prisma.itemReference.findFirst({ where: { gtin13: first.get("Hex bolt 1/4-20 x 1in") } });
    expect(bolt).toMatchObject({ partNumber: "SH-HB1420", manufacturer: "Seed Hardware", conversionFactor: 50 });

    const second = await seedCatalog();
    expect(second).toEqual(first);
    expect(await counts()).toEqual(after);
  });
});
