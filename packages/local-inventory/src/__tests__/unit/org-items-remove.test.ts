/** Removing an org item through its route. Real Postgres; describeDb skips without one. */
import { beforeEach, expect, it } from "vitest";
import { db } from "../../lib/db/index";
import { remove } from "../../routes/orgItems";
import { configureLocalInventory } from "../../runtime";
import { describeDb } from "../helpers/db";
import { TEST_ORG_ID, TEST_ORG_ID_2 } from "../helpers/seed";
import { setupIntegrationDb } from "../helpers/setup";

setupIntegrationDb();

const GTIN = "0000000000017";
const del = () => remove({ req: new Request(`http://test/api/inventory/org-items/${GTIN}`, { method: "DELETE" }), params: { gtin13: GTIN } });

describeDb("DELETE org-items", () => {
  beforeEach(() => {
    configureLocalInventory({
      auth: { getPrincipal: async () => ({ id: 7, name: "Morgan Manager" }) },
      org: async () => ({ id: TEST_ORG_ID, name: "Org One" }),
    });
  });

  it("removes only this org's item, logging its count under who removed it", async () => {
    await db.orgItem.create({ data: { orgId: TEST_ORG_ID, gtin13: GTIN, existingQuantity: 3 } });
    await db.orgItem.create({ data: { orgId: TEST_ORG_ID_2, gtin13: GTIN, existingQuantity: 8 } });

    await del();

    expect(await db.orgItem.findMany()).toMatchObject([{ orgId: TEST_ORG_ID_2, existingQuantity: 8 }]);
    expect(await db.inventoryLog.findMany()).toMatchObject([
      { userId: 7, username: "Morgan Manager", fieldChanged: "deleted", valueBefore: expect.stringContaining('"existingQuantity":3') },
    ]);
  });

  it("answers 404 for an item this org doesn't hold", async () => {
    await expect(del()).rejects.toMatchObject({ status: 404 });
  });
});
