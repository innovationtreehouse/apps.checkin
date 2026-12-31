/** Provisional parts and unit conflicts as a manager lists and settles them, and catalog verdicts that contradict one already applied. Real Postgres; describeDb skips without one. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildProvisionalGtin13 } from "@checkin/gtin";
import type { InventoryRouteCtx, OrgEventRecord } from "../../contract";
import { db } from "../../lib/db/index";
import type { InventoryProvisionalItemStatus } from "../../lib/db/schema";
import { orgEventConsumer } from "../../lib/services/orgEventConsumer";
import { provisionalItems, resolveMergeConflict } from "../../routes/provisional";
import { configureLocalInventory } from "../../runtime";
import { describeDb, unsealed } from "../helpers/db";
import { TEST_ORG_ID, TEST_ORG_ID_2 } from "../helpers/seed";
import { setupIntegrationDb } from "../helpers/setup";

setupIntegrationDb();

const MANAGER = { id: 7, name: "Morgan Manager" };
const PROVISIONAL = buildProvisionalGtin13(42);
const REAL = "0000000000017";
const OTHER_REAL = "0000000000024";

const ctx = (body: object = {}, id?: number): InventoryRouteCtx => ({
  req: new Request("http://test/api/inventory", { method: "POST", body: JSON.stringify(body) }),
  params: id === undefined ? {} : { id: String(id) },
});
const stock = async (gtin13: string) => (await db.orgItem.findFirst({ where: { gtin13 } }))?.existingQuantity ?? null;

beforeEach(() => {
  configureLocalInventory({
    auth: { getPrincipal: async () => MANAGER },
    org: async () => ({ id: TEST_ORG_ID, name: "Org One" }),
  });
});
afterEach(() => vi.restoreAllMocks());

describeDb("GET provisional items", () => {
  it("lists this org's parts, newest first", async () => {
    const add = (orgId: string, sequence: number, name: string, proposedAt: Date) =>
      db.inventoryProvisionalItem.create({ data: { orgId, provisionalGtin13: buildProvisionalGtin13(sequence), name, usageBehavior: "Unknown", proposedAt } });
    await add(TEST_ORG_ID, 1, "Older", new Date("2026-01-01"));
    await add(TEST_ORG_ID, 2, "Newer", new Date("2026-02-01"));
    await add(TEST_ORG_ID_2, 3, "Another org's", new Date("2026-03-01"));

    const { InventoryProvisionalItem } = await provisionalItems(ctx());

    expect((InventoryProvisionalItem as { name: string }[]).map((p) => p.name)).toEqual(["Newer", "Older"]);
  });
});

describeDb("settling a unit conflict", () => {
  let conflictId: number;

  async function openConflict(orgId = TEST_ORG_ID) {
    await db.orgItem.create({ data: { orgId, gtin13: PROVISIONAL, existingQuantity: 4 } });
    await db.orgItem.create({ data: { orgId, gtin13: REAL, existingQuantity: 6 } });
    conflictId = (
      await db.inventoryMergeConflict.create({
        data: { orgId, provisionalGtin13: PROVISIONAL, realGtin13: REAL, conflictType: "uom_mismatch", provisionalConversionFactor: 12, sourceEventId: 1 },
      })
    ).id;
  }

  it("returns the settled conflict, with the stock on the real part under the manager's name", async () => {
    await openConflict();
    const { InventoryMergeConflict } = await resolveMergeConflict(ctx({ quantityMethod: "sum" }, conflictId));

    expect(InventoryMergeConflict).toMatchObject({ id: conflictId, status: "resolved", resolvedByUserId: MANAGER.id, resolvedAt: expect.any(Date) });
    expect(await stock(REAL)).toBe(10);
    expect(await stock(PROVISIONAL)).toBeNull();
    expect(await db.inventoryLog.findFirst({ where: { gtin13: REAL } })).toMatchObject({
      userId: MANAGER.id, username: MANAGER.name, valueBefore: "6", valueAfter: "10",
    });
  });

  it("refuses settling it twice, keeping the first decision", async () => {
    await openConflict();
    await resolveMergeConflict(ctx({ quantityMethod: "sum" }, conflictId));
    await expect(resolveMergeConflict(ctx({ quantityMethod: "use_existing" }, conflictId))).rejects.toMatchObject({
      status: 400,
      message: "Conflict is already resolved",
    });
    expect(await stock(REAL)).toBe(10);
  });

  it("refuses an unknown method and leaves both counts", async () => {
    await openConflict();
    await expect(resolveMergeConflict(ctx({ quantityMethod: "average" }, conflictId))).rejects.toMatchObject({ status: 400 });
    expect(await stock(REAL)).toBe(6);
    expect(await stock(PROVISIONAL)).toBe(4);
  });

  it("answers 404 for another org's conflict and leaves it open", async () => {
    await openConflict(TEST_ORG_ID_2);
    await expect(resolveMergeConflict(ctx({ quantityMethod: "sum" }, conflictId))).rejects.toMatchObject({ status: 404 });
    expect(await db.inventoryMergeConflict.findUnique({ where: { id: conflictId } })).toMatchObject({ status: "pending" });
    expect(await stock(REAL)).toBe(6);
  });
});

describeDb("a catalog verdict that contradicts the one already applied", () => {
  const event = (eventType: string, body: Record<string, unknown>): OrgEventRecord => ({
    id: 5, orgId: TEST_ORG_ID, eventType, payload: JSON.stringify({ version: 1, provisionalGtin13: PROVISIONAL, ...body }), createdAt: new Date(),
  });

  it.each<[string, InventoryProvisionalItemStatus, string | null, OrgEventRecord]>([
    ["an approval of a rejected part", "rejected", null, event("provisional_approved", { realGtin13: REAL, name: "Widget" })],
    ["a mapping of a rejected part", "rejected", null, event("provisional_mapped_to_existing", { realGtin13: REAL, conversionFactor: 1 })],
    ["a rejection of an approved part", "approved", OTHER_REAL, event("provisional_rejected", { rejectionReason: "dup" })],
  ])("holds %s as a failed event and moves no stock", async (_label, status, resolvedToGtin13, verdict) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const heldUnder = resolvedToGtin13 ?? PROVISIONAL;
    await unsealed().inventoryProvisionalItem.create({
      data: { orgId: TEST_ORG_ID, provisionalGtin13: PROVISIONAL, name: "Widget", usageBehavior: "Unknown", status, resolvedToGtin13 },
    });
    await db.orgItem.create({ data: { orgId: TEST_ORG_ID, gtin13: heldUnder, existingQuantity: 3 } });

    await orgEventConsumer.onOrgEvents([verdict]);

    expect(await db.inventoryReceivedOrgEvent.findMany()).toMatchObject([{ id: 5, status: "failed", failureReason: expect.any(String) }]);
    expect(await db.inventoryProvisionalItem.findFirst()).toMatchObject({ status, resolvedToGtin13 });
    expect(await db.orgItem.findMany()).toMatchObject([{ gtin13: heldUnder, existingQuantity: 3 }]);
  });
});
