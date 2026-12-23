/** Two people adding the same item to one org at once. Real Postgres; describeDb skips without one. */
import { backendPid, waitersBehind } from "@checkin/pg-test-harness";
import { expect, it } from "vitest";
import { db } from "../../lib/db/index";
import { create } from "../../routes/orgItems";
import { configureLocalInventory } from "../../runtime";
import { describeDb } from "../helpers/db";
import { TEST_ORG_ID } from "../helpers/seed";
import { setupIntegrationDb } from "../helpers/setup";

setupIntegrationDb();

const GTIN = "4006381333931";

describeDb("adding an item someone else is adding", () => {
  it("answers that it already exists, keeps their row and logs nothing", async () => {
    configureLocalInventory({
      auth: { getPrincipal: async () => ({ id: 7, name: "Morgan Manager" }) },
      org: async () => ({ id: TEST_ORG_ID, name: "Org One" }),
      catalog: { searchItems: async () => [], getActiveItem: async (gtin13: string) => ({ gtin13 }) },
    });

    let commit!: () => void;
    const gate = new Promise<void>((r) => (commit = r));
    let added!: (pid: number) => void;
    const holding = new Promise<number>((r) => (added = r));
    const first = db.$transaction(
      async (tx) => {
        await tx.orgItem.create({ data: { orgId: TEST_ORG_ID, gtin13: GTIN, existingQuantity: 5 } });
        added(await backendPid(tx));
        await gate;
      },
      { timeout: 20_000 },
    );
    const pid = await holding;
    const req = new Request("http://test", { method: "POST", body: JSON.stringify({ gtin13: GTIN, existingQuantity: 9 }) });
    const second = Promise.allSettled([create({ req, params: {} })]);
    try {
      await waitersBehind(db, pid);
    } finally {
      commit();
      await first;
    }

    expect(await second).toMatchObject([
      { status: "rejected", reason: { status: 409, message: "Organization entry already exists for this GTIN-13. Use PUT to update." } },
    ]);
    expect(await db.orgItem.findMany()).toMatchObject([{ gtin13: GTIN, existingQuantity: 5 }]);
    expect(await db.inventoryLog.count()).toBe(0);
  });
});
