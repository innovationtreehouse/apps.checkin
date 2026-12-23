/** A vendor listed as non-inventory: listing from a receipt, its waiting receipts, intake, removal, org scope. */
import { beforeEach, expect, it, vi } from "vitest";
import { db } from "../../db";
import { ingestReceipt } from "../../services/receiptIntakeService";
import { nonInventoryVendorService } from "../../services/nonInventoryVendorService";
import { describeDb } from "../helpers/db";
import { MANAGER, OTHER_ORG_ID, TEST_ORG_ID, buildReceiptPayload, clearAll, configure, makeLineStatus, makeReceipt, recordingSinks } from "../helpers/setup";

let sinks: ReturnType<typeof recordingSinks>;

beforeEach(async () => {
  await clearAll();
  sinks = recordingSinks();
  configure({ ...sinks });
});

async function waiting(vendorName: string | null, lineCount = 2, orgId = TEST_ORG_ID) {
  const r = await makeReceipt({ state: "pending_review", lineCount, vendorName, orgId });
  await makeLineStatus(r.id, { receiptLineItemId: 1, recognitionStatus: "unrecognized" });
  for (let i = 2; i <= lineCount; i++) await makeLineStatus(r.id, { receiptLineItemId: i, recognitionStatus: "recognized", assignedGtin13: "0000000000017" });
  return r;
}

const statuses = async (id: number) =>
  (await db.receivedReceiptLineStatus.findMany({ where: { receivedReceiptId: id }, orderBy: { receiptLineItemId: "asc" } })).map((l) => l.recognitionStatus);

describeDb("listing a vendor from a receipt", () => {
  it("saves the name as given and its key, and marks every line of each waiting receipt from it", async () => {
    const r = await waiting("Duke Energy, Inc.");
    const sameVendor = await waiting("DUKE ENERGY INC");
    const other = await waiting("Acme Hardware");

    await nonInventoryVendorService.markFromReceipt(r.id);

    const rows = await db.nonInventoryVendor.findMany();
    expect(rows).toEqual([expect.objectContaining({ orgId: TEST_ORG_ID, vendorName: "Duke Energy, Inc.", vendorKey: "duke energy", addedByUserId: MANAGER.id, addedByName: MANAGER.name })]);
    for (const id of [r.id, sameVendor.id]) {
      expect(await statuses(id)).toEqual(["non_inventory", "non_inventory"]);
      const after = await db.receivedReceipt.findUniqueOrThrow({ where: { id } });
      expect(after.state).toBe("resolved");
    }
    expect(await statuses(other.id)).toEqual(["unrecognized", "recognized"]);
    const lines = await db.receivedReceiptLineStatus.findMany({ where: { receivedReceiptId: r.id } });
    expect(lines.every((l) => l.assignedGtin13 === null)).toBe(true);
    expect(sinks.calls.expense.flatMap((x) => x.lineItems).every((li) => (li as { nonInventory?: boolean }).nonInventory === true)).toBe(true);
    expect(sinks.calls.inventory).toEqual([]);
  });

  it("logs the listing and each line it marks", async () => {
    const r = await waiting("Duke Energy");
    await nonInventoryVendorService.markFromReceipt(r.id);
    const events = await db.workflowAuditLog.findMany({ where: { receivedReceiptId: r.id }, orderBy: { id: "asc" } });
    expect(events.filter((e) => e.eventType === "vendor_marked_non_inventory")).toEqual([
      expect.objectContaining({ actorUserId: MANAGER.id, details: JSON.stringify({ vendorName: "Duke Energy" }) }),
    ]);
    expect(events.filter((e) => e.eventType === "line_marked_non_inventory")).toHaveLength(2);
  });

  it("listing a vendor already listed keeps the first entry and still marks the receipt", async () => {
    const first = await waiting("Duke Energy");
    await nonInventoryVendorService.markFromReceipt(first.id);
    configure({ ...sinks, principal: { id: 8, name: "other manager" } });
    const second = await waiting("Duke Energy, Inc.");
    await db.receivedReceiptLineStatus.updateMany({ where: { receivedReceiptId: second.id }, data: { recognitionStatus: "unrecognized" } });
    await nonInventoryVendorService.markFromReceipt(second.id);
    expect(await db.nonInventoryVendor.findMany()).toEqual([expect.objectContaining({ vendorName: "Duke Energy", addedByUserId: MANAGER.id })]);
    expect(await statuses(second.id)).toEqual(["non_inventory", "non_inventory"]);
  });

  it("stopping partway keeps the vendor listed and the marks made, and listing it again marks the rest", async () => {
    const receipts = [await waiting("Duke Energy"), await waiting("Duke Energy"), await waiting("Duke Energy")];
    const all = () => Promise.all(receipts.map(async ({ id }) => ({ id, statuses: await statuses(id) })));
    const marked = ["non_inventory", "non_inventory"];

    // The second receipt the listing reaches, whichever it is, fails.
    const findMany = db.receivedReceiptLineStatus.findMany.bind(db.receivedReceiptLineStatus);
    const reached = new Set<unknown>();
    const spy = vi.spyOn(db.receivedReceiptLineStatus, "findMany").mockImplementation((async (args: Parameters<typeof findMany>[0]) => {
      reached.add(args?.where?.receivedReceiptId);
      if (reached.size > 1) throw new Error("db blip");
      return findMany(args);
    }) as never);
    try {
      await expect(nonInventoryVendorService.markFromReceipt(receipts[0].id)).rejects.toThrow("db blip");
    } finally {
      spy.mockRestore();
    }

    expect(await db.nonInventoryVendor.findMany()).toEqual([expect.objectContaining({ vendorName: "Duke Energy" })]);
    const partway = await all();
    expect(partway.filter((r) => reached.has(r.id) && r.statuses.every((s) => s === "non_inventory"))).toHaveLength(1);
    const unmarked = partway.filter((r) => r.statuses.includes("unrecognized"));
    expect(unmarked.map((r) => r.statuses)).toEqual([["unrecognized", "recognized"], ["unrecognized", "recognized"]]);
    for (const { id } of unmarked) expect((await db.receivedReceipt.findUniqueOrThrow({ where: { id } })).state).toBe("pending_review");

    await nonInventoryVendorService.markFromReceipt(unmarked[0].id);

    expect((await all()).map((r) => r.statuses)).toEqual([marked, marked, marked]);
    expect(await db.nonInventoryVendor.count()).toBe(1);
  });

  it("refuses a receipt with no vendor name (422) and one no longer editable (409)", async () => {
    const nameless = await waiting(null);
    await expect(nonInventoryVendorService.markFromReceipt(nameless.id)).rejects.toMatchObject({ status: 422 });
    const resolved = await makeReceipt({ state: "resolved", vendorName: "Duke Energy" });
    await expect(nonInventoryVendorService.markFromReceipt(resolved.id)).rejects.toMatchObject({ status: 409 });
    expect(await db.nonInventoryVendor.count()).toBe(0);
  });

  it("never touches another org's receipts", async () => {
    const mine = await waiting("Duke Energy");
    const theirs = await waiting("Duke Energy", 2, OTHER_ORG_ID);
    await nonInventoryVendorService.markFromReceipt(mine.id);
    expect(await statuses(theirs.id)).toEqual(["unrecognized", "recognized"]);
    await expect(nonInventoryVendorService.markFromReceipt(theirs.id)).rejects.toMatchObject({ status: 404 });
  });
});

describeDb("a listed vendor's receipt arriving", () => {
  const lookupItems = async () => {
    throw new Error("the catalog is not asked about a listed vendor");
  };

  it("arrives with every line non-inventory, skips the catalog and goes straight to apply", async () => {
    const r = await waiting("Duke Energy");
    await nonInventoryVendorService.markFromReceipt(r.id);
    sinks = recordingSinks();
    configure({ ...sinks, catalogReader: { lookupItems, checkReferences: lookupItems, getOrgProvisionalItem: async () => null, searchOrgProvisionalItems: async () => [], getActiveItem: async () => null } });

    const res = await ingestReceipt(buildReceiptPayload({ vendorName: "DUKE ENERGY, INC.", lineCount: 3 }));

    expect(res).toMatchObject({ created: true, state: "resolved" });
    expect(await statuses(res.id)).toEqual(["non_inventory", "non_inventory", "non_inventory"]);
    expect(sinks.calls.expense).toHaveLength(1);
    expect(sinks.calls.expense[0].lineItems.every((li) => (li as { nonInventory?: boolean }).nonInventory === true)).toBe(true);
    const created = await db.workflowAuditLog.findFirstOrThrow({ where: { receivedReceiptId: res.id, eventType: "receipt_created" } });
    expect(created.details).toBe("vendor listed as non-inventory");
  });

  it("comes to part mapping again once the vendor is removed", async () => {
    const r = await waiting("Duke Energy");
    await nonInventoryVendorService.markFromReceipt(r.id);
    const [row] = await nonInventoryVendorService.list();
    await nonInventoryVendorService.remove(row.id);

    const res = await ingestReceipt(buildReceiptPayload({ vendorName: "Duke Energy" }));
    expect(res.state).toBe("pending_review");
    expect(await statuses(res.id)).toEqual(["unrecognized"]);
    expect(await statuses(r.id)).toEqual(["non_inventory", "non_inventory"]);
    expect(await db.workflowAuditLog.count({ where: { eventType: "vendor_unmarked_non_inventory" } })).toBe(1);
  });

  it("another org's listing does not apply", async () => {
    await db.nonInventoryVendor.create({ data: { orgId: OTHER_ORG_ID, vendorName: "Duke Energy", vendorKey: "duke energy", addedByUserId: 1 } });
    const res = await ingestReceipt(buildReceiptPayload({ vendorName: "Duke Energy" }));
    expect(res.state).toBe("pending_review");
  });
});

describeDb("the vendor list", () => {
  it("lists the org's vendors by name, without the key or org", async () => {
    await db.nonInventoryVendor.createMany({
      data: [
        { orgId: TEST_ORG_ID, vendorName: "Water Co", vendorKey: "water", addedByUserId: 1, addedByName: "Pat" },
        { orgId: TEST_ORG_ID, vendorName: "Duke Energy", vendorKey: "duke energy", addedByUserId: 1, addedByName: "Pat" },
        { orgId: OTHER_ORG_ID, vendorName: "Gas Co", vendorKey: "gas", addedByUserId: 1 },
      ],
    });
    const rows = await nonInventoryVendorService.list();
    expect(rows.map((r) => r.vendorName)).toEqual(["Duke Energy", "Water Co"]);
    expect(Object.keys(rows[0]).sort()).toEqual(["addedByName", "createdAt", "id", "vendorName"]);
  });

  it("removing another org's vendor is a 404 and leaves it listed", async () => {
    const theirs = await db.nonInventoryVendor.create({ data: { orgId: OTHER_ORG_ID, vendorName: "Gas Co", vendorKey: "gas", addedByUserId: 1 } });
    await expect(nonInventoryVendorService.remove(theirs.id)).rejects.toMatchObject({ status: 404 });
    expect(await db.nonInventoryVendor.count()).toBe(1);
  });
});
