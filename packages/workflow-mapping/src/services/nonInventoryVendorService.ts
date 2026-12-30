import { httpError } from "@checkin/component-kit";
import { db, isUniqueConstraintError } from "../db";
import { EDITABLE_RECEIPT_WHERE, type ReceivedReceipt } from "../db/schema";
import { insertAuditEvent } from "../lib/audit";
import { tryAutoProceedApply } from "../lib/auto-proceed";
import { parseStoredReceipt } from "../lib/parse-receipt";
import { vendorKeyOf } from "../lib/vendor-key";
import { getOrgId, requireActor, type Actor } from "../runtime";
import { assertEditable, auditStockCount, loadReceipt, lockLine } from "./receiptLookup";

export interface NonInventoryVendorRow {
  id: number;
  vendorName: string;
  addedByName: string | null;
  createdAt: Date;
}

/** Whether the org lists this vendor name as non-inventory. */
export async function isNonInventoryVendor(orgId: string, vendorName: string | null): Promise<boolean> {
  const vendorKey = vendorName ? vendorKeyOf(vendorName) : "";
  if (!vendorKey) return false;
  return (await db.nonInventoryVendor.count({ where: { orgId, vendorKey } })) > 0;
}

/** Marks every line of one editable receipt non-inventory, then sends the receipt on. */
async function markReceiptLines(receipt: Pick<ReceivedReceipt, "id" | "orgId" | "state" | "receiptJson">, actor: Actor): Promise<void> {
  const lines = await db.receivedReceiptLineStatus.findMany({
    where: { receivedReceiptId: receipt.id, recognitionStatus: { not: "non_inventory" } },
    select: { id: true },
  });
  for (const { id } of lines) {
    await db.$transaction(async (tx) => {
      const before = await lockLine(tx, id);
      const { count } = await tx.receivedReceiptLineStatus.updateMany({
        where: { id, receivedReceipt: EDITABLE_RECEIPT_WHERE },
        data: { recognitionStatus: "non_inventory", assignedGtin13: null, provisionalItemGtin13: null, proposedName: null, stockCount: null },
      });
      if (count === 0) return;
      const by = { orgId: receipt.orgId, actorUserId: actor.id, actorUsername: actor.name, receivedReceiptId: receipt.id, lineStatusId: id };
      await insertAuditEvent(tx, { ...by, eventType: "line_marked_non_inventory", details: JSON.stringify({ byVendor: true }) });
      await auditStockCount(tx, by, before?.stockCount ?? null, null);
    });
  }
  await tryAutoProceedApply(receipt.id, receipt, actor);
}

export const nonInventoryVendorService = {
  async list(): Promise<NonInventoryVendorRow[]> {
    await requireActor();
    return db.nonInventoryVendor.findMany({
      where: { orgId: await getOrgId() },
      select: { id: true, vendorName: true, addedByName: true, createdAt: true },
      orderBy: { vendorName: "asc" },
    });
  },

  /**
   * Lists the receipt's vendor as non-inventory, then marks every line of each of the org's
   * receipts still waiting in receiving from that vendor, this one included. Listing a vendor
   * already listed keeps the first entry.
   */
  async markFromReceipt(receiptId: number): Promise<void> {
    const actor = await requireActor();
    const received = await loadReceipt(receiptId);
    assertEditable(received);
    const parsed = parseStoredReceipt(received.receiptJson);
    if (!parsed.ok) throw httpError(422, parsed.error);
    const vendorName = parsed.receipt.vendorName?.trim() ?? "";
    const vendorKey = vendorKeyOf(vendorName);
    if (!vendorKey) throw httpError(422, "This receipt has no vendor name to list");

    try {
      await db.$transaction(async (tx) => {
        await tx.nonInventoryVendor.create({
          data: { orgId: received.orgId, vendorName, vendorKey, addedByUserId: actor.id, addedByName: actor.name },
        });
        await insertAuditEvent(tx, {
          orgId: received.orgId,
          actorUserId: actor.id,
          actorUsername: actor.name,
          eventType: "vendor_marked_non_inventory",
          receivedReceiptId: receiptId,
          details: JSON.stringify({ vendorName }),
        });
      });
    } catch (err) {
      if (!isUniqueConstraintError(err)) throw err;
    }

    // ponytail: parses each waiting receipt to read its vendor; the receiving queue is small.
    const waiting = await db.receivedReceipt.findMany({ where: { orgId: received.orgId, ...EDITABLE_RECEIPT_WHERE } });
    for (const row of waiting) {
      const p = parseStoredReceipt(row.receiptJson);
      if (p.ok && p.receipt.vendorName && vendorKeyOf(p.receipt.vendorName) === vendorKey) await markReceiptLines(row, actor);
    }
  },

  /** Unlists a vendor. Receipts already marked keep their marks. */
  async remove(id: number): Promise<void> {
    const actor = await requireActor();
    const orgId = await getOrgId();
    const row = await db.nonInventoryVendor.findUnique({ where: { id } });
    if (!row || row.orgId !== orgId) throw httpError(404, "Not found");
    await db.$transaction(async (tx) => {
      await tx.nonInventoryVendor.delete({ where: { id } });
      await insertAuditEvent(tx, {
        orgId,
        actorUserId: actor.id,
        actorUsername: actor.name,
        eventType: "vendor_unmarked_non_inventory",
        details: JSON.stringify({ vendorName: row.vendorName }),
      });
    });
  },
};
