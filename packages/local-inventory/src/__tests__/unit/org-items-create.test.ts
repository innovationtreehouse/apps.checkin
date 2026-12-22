/** Adding an org item takes only a checked GTIN-13 of an active catalog item, or a pending or catalog-rejected provisional part of the org. Real Postgres; describeDb skips without one. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildProvisionalGtin13 } from "@checkin/gtin";
import { describeDb, unsealed } from "../helpers/db";
import { db } from "../../lib/db/index";
import { InventoryProvisionalItemStatus } from "../../lib/db/schema";
import { create, update } from "../../routes/orgItems";
import { configureLocalInventory, getServices } from "../../runtime";
import { setupIntegrationDb } from "../helpers/setup";
import { TEST_ORG_ID, TEST_ORG_ID_2 } from "../helpers/seed";

setupIntegrationDb();

const CATALOG_GTIN = "4006381333931";
const PROVISIONAL = buildProvisionalGtin13(123);

/** A NotWiredError from a second copy of component-kit, as a built app can load: the kit's brand and name, another class. */
const foreignNotWired = (port: string) =>
  Object.assign(new Error(`${port} is not wired`), { name: "NotWiredError", kind: "settings", [Symbol.for("@checkin/component-kit/KindedError")]: true, [Symbol.for("@checkin/component-kit/NotWiredError")]: true });

const post = (gtin13: string) =>
  create({ req: new Request("http://test/api/inventory/org-items", { method: "POST", body: JSON.stringify({ gtin13 }) }), params: {} });

function provisional(gtin13: string, status: InventoryProvisionalItemStatus, { orgId = TEST_ORG_ID, resolvedToGtin13 = null as string | null } = {}) {
  return unsealed().inventoryProvisionalItem.create({ data: { orgId, provisionalGtin13: gtin13, name: "Widget", usageBehavior: "consumable", status, resolvedToGtin13 } });
}

describeDb("POST org-items", () => {
  beforeEach(() => {
    configureLocalInventory({
      auth: { getPrincipal: async () => ({ id: 1, name: "Manager" }) },
      org: async () => ({ id: TEST_ORG_ID, name: "Org One" }),
      catalog: { searchItems: async () => [], getActiveItem: async (gtin13: string) => (gtin13 === CATALOG_GTIN ? { gtin13 } : null) },
    });
  });

  it("adds a catalog item", async () => {
    expect(await post(CATALOG_GTIN)).toMatchObject({ OrgItem: { gtin13: CATALOG_GTIN } });
  });

  it("adds a pending provisional part of the org", async () => {
    await provisional(PROVISIONAL, InventoryProvisionalItemStatus.pending);
    expect(await post(PROVISIONAL)).toMatchObject({ OrgItem: { gtin13: PROVISIONAL } });
  });

  it.each([InventoryProvisionalItemStatus.approved, InventoryProvisionalItemStatus.mapped_to_existing])("refuses a %s provisional part, naming the real part it became", async (status) => {
    await provisional(PROVISIONAL, status, { resolvedToGtin13: CATALOG_GTIN });
    await expect(post(PROVISIONAL)).rejects.toMatchObject({ status: 400, message: `P000123 is now ${CATALOG_GTIN}; pick that part instead` });
  });

  it("adds a catalog-rejected provisional part as a local-only part", async () => {
    await provisional(PROVISIONAL, InventoryProvisionalItemStatus.rejected);
    expect(await post(PROVISIONAL)).toMatchObject({ OrgItem: { gtin13: PROVISIONAL } });
  });

  it("refuses another org's provisional part", async () => {
    await provisional(PROVISIONAL, InventoryProvisionalItemStatus.pending, { orgId: TEST_ORG_ID_2 });
    await expect(post(PROVISIONAL)).rejects.toMatchObject({ status: 400, message: "No active catalog item or pending provisional part has Part ID P000123" });
  });

  it("answers 502 and adds nothing when the catalog can't be reached", async () => {
    configureLocalInventory({
      auth: { getPrincipal: async () => ({ id: 1, name: "Manager" }) },
      org: async () => ({ id: TEST_ORG_ID, name: "Org One" }),
      catalog: { searchItems: async () => [], getActiveItem: async () => { throw new Error("catalog down"); } },
    });
    await expect(post(CATALOG_GTIN)).rejects.toMatchObject({ status: 502 });
    expect(await db.orgItem.count()).toBe(0);
  });

  it("answers 503 \"No catalog is connected\" when the host bound no catalog, rather than calling the part unknown", async () => {
    configureLocalInventory({
      auth: { getPrincipal: async () => ({ id: 1, name: "Manager" }) },
      org: async () => ({ id: TEST_ORG_ID, name: "Org One" }),
    });
    await expect(post(CATALOG_GTIN)).rejects.toMatchObject({ status: 503, message: "No catalog is connected" });
    expect(await db.orgItem.count()).toBe(0);
  });

  it("answers 503 \"No catalog is connected\" for an unbound catalog from another copy of the kit", async () => {
    configureLocalInventory({
      auth: { getPrincipal: async () => ({ id: 1, name: "Manager" }) },
      org: async () => ({ id: TEST_ORG_ID, name: "Org One" }),
      catalog: { searchItems: async () => [], getActiveItem: async () => { throw foreignNotWired("catalog.getActiveItem"); } },
    });
    await expect(post(CATALOG_GTIN)).rejects.toMatchObject({ status: 503, message: "No catalog is connected" });
    expect(await db.orgItem.count()).toBe(0);
  });

  it("answers 503 naming who fixes it when the catalog database does not exist, adding nothing", async () => {
    configureLocalInventory({
      auth: { getPrincipal: async () => ({ id: 1, name: "Manager" }) },
      org: async () => ({ id: TEST_ORG_ID, name: "Org One" }),
      catalog: { searchItems: async () => [], getActiveItem: async () => { throw Object.assign(new Error("Database does not exist"), { code: "P1003" }); } },
    });
    await expect(post(CATALOG_GTIN)).rejects.toMatchObject({ status: 503, message: "The catalog database does not exist; the infra operator checks its settings" });
    expect(await db.orgItem.count()).toBe(0);
  });

  it("refuses a wrong check digit and a GTIN that is no active catalog item, adding nothing", async () => {
    await expect(post("4006381333932")).rejects.toMatchObject({ status: 400 });
    await expect(post("0012345678905")).rejects.toMatchObject({ status: 400 });
    expect(await db.orgItem.count()).toBe(0);
  });
});

describe("an org item's quantities are whole numbers from 0 up", () => {
  const json = (method: string, body: object) =>
    new Request("http://test/api/inventory/org-items", { method, body: JSON.stringify(body) });

  it.each([
    ["existingQuantity", -1],
    ["existingQuantity", 1.5],
    ["desiredQuantity", -1],
    ["desiredQuantity", 1.5],
  ])("refuses %s %s on add and on edit, saving nothing", async (field, value) => {
    const { inventoryService } = getServices();
    const saves = [
      vi.spyOn(inventoryService, "createItem").mockResolvedValue(null),
      vi.spyOn(inventoryService, "updateItem").mockResolvedValue(null),
    ];
    const refused = { status: 400, fields: [field] };

    await expect(create({ req: json("POST", { gtin13: CATALOG_GTIN, [field]: value }), params: {} })).rejects.toMatchObject(refused);
    await expect(update({ req: json("PUT", { [field]: value }), params: { gtin13: CATALOG_GTIN } })).rejects.toMatchObject(refused);

    for (const save of saves) {
      expect(save).not.toHaveBeenCalled();
      save.mockRestore();
    }
  });
});
