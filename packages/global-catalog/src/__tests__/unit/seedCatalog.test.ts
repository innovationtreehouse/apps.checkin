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

    const second = await seedCatalog();
    expect(second).toEqual(first);
    expect(await counts()).toEqual(after);
  });
});
