/** Deleting a location while an item is being placed there. Real Postgres; describeDb skips without one. */
import { backendPid, waitersBehind } from "@checkin/pg-test-harness";
import { beforeEach, expect, it } from "vitest";
import { db } from "../../lib/db/index";
import { remove } from "../../routes/locations";
import { configureLocalInventory } from "../../runtime";
import { describeDb } from "../helpers/db";
import { TEST_ORG_ID } from "../helpers/seed";
import { setupIntegrationDb } from "../helpers/setup";

setupIntegrationDb();

describeDb("deleting a location", () => {
  beforeEach(() => {
    configureLocalInventory({
      auth: { getPrincipal: async () => ({ id: 7, name: "Morgan Manager" }) },
      org: async () => ({ id: TEST_ORG_ID, name: "Org One" }),
    });
  });

  it.each(["locationId", "backstockLocationId"] as const)("is refused as in use, and logs nothing, when an item takes it as its %s meanwhile", async (field) => {
    const { id } = await db.location.create({ data: { orgId: TEST_ORG_ID, name: "Shelf" } });

    const at: { locationId?: number; backstockLocationId?: number } = { [field]: id };

    let commit!: () => void;
    const gate = new Promise<void>((r) => (commit = r));
    let placed!: (pid: number) => void;
    const holding = new Promise<number>((r) => (placed = r));
    const placing = db.$transaction(
      async (tx) => {
        await tx.orgItem.create({ data: { orgId: TEST_ORG_ID, gtin13: "0000000000017", ...at } });
        placed(await backendPid(tx));
        await gate;
      },
      { timeout: 20_000 },
    );
    const pid = await holding;
    const deleting = Promise.allSettled([remove({ req: new Request("http://test", { method: "DELETE" }), params: { id: String(id) } })]);
    try {
      await waitersBehind(db, pid);
    } finally {
      commit();
      await placing;
    }

    expect(await deleting).toMatchObject([{ status: "rejected", reason: { status: 409, message: "Location is in use and cannot be deleted" } }]);
    expect(await db.location.count({ where: { id } })).toBe(1);
    expect(await db.locationLog.count()).toBe(0);
  });
});
