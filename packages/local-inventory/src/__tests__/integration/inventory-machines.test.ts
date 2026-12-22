/** The two inventory machines on the lifecycle engine, against Postgres: their columns' enums and defaults, their scope, their log rows and their refusals. */
import { apply, startsOf } from "@checkin/lifecycle";
import { expect, it } from "vitest";
import { describeDb, unsealed } from "../helpers/db";
import { TEST_ORG_ID, TEST_ORG_ID_2 } from "../helpers/seed";
import { setupIntegrationDb } from "../helpers/setup";
import { db } from "../../lib/db/index";
import type { InventoryMergeConflictStatus, InventoryProvisionalItemStatus } from "../../lib/db/schema";
import { createInventoryRepository } from "../../lib/repositories/inventoryRepository";
import { createProvisionalItemRepository } from "../../lib/repositories/provisionalItemRepository";
import { createProvisionalResolutionRepository } from "../../lib/repositories/provisionalResolutionRepository";
import { createProvisionalItemService } from "../../lib/services/provisionalItemService";
import { mergeConflictMachine } from "../../workflows/merge-conflict.machine";
import { provisionalItemMachine } from "../../workflows/provisional-item.machine";

setupIntegrationDb();

const PROV = "2000000000015";
const REAL = "0000000000017";

const service = () =>
  createProvisionalItemService({
    provisionalRepo: createProvisionalItemRepository(db),
    resolutionRepo: createProvisionalResolutionRepository(db),
    inventoryRepo: createInventoryRepository(db),
    db,
  });
const provisional = (status: InventoryProvisionalItemStatus, orgId = TEST_ORG_ID) =>
  unsealed().inventoryProvisionalItem.create({ data: { orgId, provisionalGtin13: PROV, name: "Widget", usageBehavior: "Unknown", status } });
const conflict = (status: InventoryMergeConflictStatus, orgId = TEST_ORG_ID) =>
  unsealed().inventoryMergeConflict.create({ data: { orgId, provisionalGtin13: PROV, realGtin13: REAL, conflictType: "uom_mismatch", sourceEventId: 1, status } });

describeDb("the status columns", () => {
  it.each([
    { machine: provisionalItemMachine, table: "provisional_items", type: "InventoryProvisionalItemStatus" },
    { machine: mergeConflictMachine, table: "inventory_merge_conflicts", type: "InventoryMergeConflictStatus" },
  ])("$table.status holds exactly its machine's states and defaults to its start", async ({ machine, table, type }) => {
    const [{ states }] = await db.$queryRawUnsafe<{ states: string[] }[]>(`SELECT enum_range(NULL::"${type}")::text[] AS states`);
    expect(states).toEqual([...machine.states]);
    const columns = await db.$queryRaw<{ udt_name: string; column_default: string }[]>`
      SELECT udt_name, column_default FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ${table} AND column_name = 'status'`;
    expect(columns).toEqual([{ udt_name: type, column_default: `'${startsOf(machine)[0]}'::"${type}"` }]);
  });
});

describeDb("provisional item moves", () => {
  it("rejects once, with its reason and one log row", async () => {
    const { id } = await provisional("pending");
    await service().rejectProvisional(TEST_ORG_ID, PROV, "dup");
    await service().rejectProvisional(TEST_ORG_ID, PROV, "again");

    const row = await db.inventoryProvisionalItem.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({ status: "rejected", rejectionReason: "dup" });
    expect(await db.provisionalItemLog.findMany()).toMatchObject([
      { orgId: TEST_ORG_ID, provisionalItemId: id, gtin13: PROV, eventType: "rejected", notes: "dup", performedBy: null, performedByUsername: null, createdAt: row.reviewedAt },
    ]);
  });

  it("refuses a second, different decision with 409, naming the move and the state", async () => {
    await provisional("rejected");
    await expect(service().approveProvisional(TEST_ORG_ID, PROV, REAL, 1)).rejects.toMatchObject({ status: 409, message: "[provisionalItem] Cannot apply 'APPROVE' in state 'rejected'" });
    await expect(service().mapProvisionalToExisting(TEST_ORG_ID, PROV, REAL, 1)).rejects.toMatchObject({ status: 409, message: "[provisionalItem] Cannot apply 'MAP_TO_EXISTING' in state 'rejected'" });
    await db.inventoryProvisionalItem.deleteMany({});
    await provisional("approved");
    await expect(service().rejectProvisional(TEST_ORG_ID, PROV)).rejects.toMatchObject({ status: 409, message: "[provisionalItem] Cannot apply 'REJECT' in state 'approved'" });
    expect(await db.provisionalItemLog.count()).toBe(0);
  });

  it("refuses an item of another organisation", async () => {
    const { id } = await provisional("pending", TEST_ORG_ID_2);
    expect(await apply(db, provisionalItemMachine, { id, orgId: TEST_ORG_ID }, "approve", { record: "none" })).toEqual({ applied: false, at: null });
    expect(await db.inventoryProvisionalItem.findUnique({ where: { id } })).toMatchObject({ status: "pending" });
  });
});

describeDb("merge conflict moves", () => {
  it("resolves once, with one log row naming who did", async () => {
    const { id } = await conflict("pending");
    await db.orgItem.create({ data: { orgId: TEST_ORG_ID, gtin13: REAL, existingQuantity: 6 } });
    const resolution = JSON.stringify({ finalQuantity: 6, method: "use_existing" });

    expect(await service().resolveConflict(id, TEST_ORG_ID, { quantityMethod: "use_existing" }, 7, "manager")).toEqual({ success: true, resolution });
    await expect(service().resolveConflict(id, TEST_ORG_ID, { quantityMethod: "use_existing" }, 7)).rejects.toMatchObject({ status: 400, message: "Conflict is already resolved" });

    const row = await db.inventoryMergeConflict.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({ status: "resolved", resolvedByUserId: 7, resolution });
    expect(await db.provisionalItemLog.findMany()).toMatchObject([
      { orgId: TEST_ORG_ID, provisionalItemId: null, gtin13: PROV, eventType: "conflict_resolved", notes: resolution, performedBy: 7, performedByUsername: "manager", createdAt: row.resolvedAt },
    ]);
  });

  it("refuses a conflict of another organisation", async () => {
    const { id } = await conflict("pending", TEST_ORG_ID_2);
    expect(await apply(db, mergeConflictMachine, { id, orgId: TEST_ORG_ID }, "resolve", { record: "none" })).toEqual({ applied: false, at: null });
  });
});
