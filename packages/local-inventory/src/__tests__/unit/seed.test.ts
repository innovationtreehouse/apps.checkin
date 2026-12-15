/** seedLocalInventory shelves each item once and leaves existing rows alone on a rerun. Real Postgres; describeDb skips without one. */
import { expect, it } from "vitest";
import { describeDb } from "../helpers/db";
import { db } from "../../lib/db/index";
import { seedLocalInventory } from "../../index";
import { setupIntegrationDb } from "../helpers/setup";
import { TEST_ORG_ID } from "../helpers/seed";

setupIntegrationDb();

const STOCK = [
  { gtin13: "4006381333931", quantity: 3, desired: 5, location: "Shelf A" },
  { gtin13: "0012345678905", quantity: 1, desired: 2, location: "Shelf A" },
  { gtin13: "0000000000017", quantity: 0, desired: 4, location: "Bin 2" },
];

describeDb("seedLocalInventory", () => {
  it("creates each location once and each item on its shelf with its counts", async () => {
    await seedLocalInventory(TEST_ORG_ID, STOCK);
    expect(await db.location.count({ where: { orgId: TEST_ORG_ID } })).toBe(2);
    const item = await db.orgItem.findUniqueOrThrow({ where: { orgGtin: { orgId: TEST_ORG_ID, gtin13: "4006381333931" } }, include: { location: true } });
    expect(item).toMatchObject({ existingQuantity: 3, desiredQuantity: 5, location: { name: "Shelf A" } });
  });

  it("is idempotent and keeps counts changed since the first run", async () => {
    await seedLocalInventory(TEST_ORG_ID, STOCK);
    await db.orgItem.update({ where: { orgGtin: { orgId: TEST_ORG_ID, gtin13: "4006381333931" } }, data: { existingQuantity: 9 } });
    await seedLocalInventory(TEST_ORG_ID, STOCK);
    expect(await db.location.count({ where: { orgId: TEST_ORG_ID } })).toBe(2);
    expect(await db.orgItem.count({ where: { orgId: TEST_ORG_ID } })).toBe(3);
    expect((await db.orgItem.findUniqueOrThrow({ where: { orgGtin: { orgId: TEST_ORG_ID, gtin13: "4006381333931" } } })).existingQuantity).toBe(9);
  });
});
