/** Receiving a backorder logs who received it. Real Postgres; describeDb skips without one. */
import { expect, it } from "vitest";
import { db } from "../../lib/db/index";
import { fulfill } from "../../routes/receiveQueue";
import { configureLocalInventory } from "../../runtime";
import { describeDb } from "../helpers/db";
import { TEST_ORG_ID } from "../helpers/seed";
import { setupIntegrationDb } from "../helpers/setup";

setupIntegrationDb();

describeDb("receiving a backorder", () => {
  it("logs the stock change under the receiver's name", async () => {
    configureLocalInventory({
      auth: { getPrincipal: async () => ({ id: 7, name: "Morgan Manager" }) },
      org: async () => ({ id: TEST_ORG_ID, name: "Org One" }),
    });
    const { id } = await db.receiveQueue.create({
      data: { orgId: TEST_ORG_ID, gtin13: "0000000000017", quantity: 2, receiptId: "r-1", lineItemId: 1 },
    });

    await fulfill({ req: new Request("http://test", { method: "POST" }), params: { id: String(id) } });

    expect(await db.inventoryLog.findMany()).toMatchObject([
      { userId: 7, username: "Morgan Manager", changeType: "received", valueAfter: "2" },
    ]);
  });
});
