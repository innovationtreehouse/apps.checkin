import { ServiceError, type StuckItem } from "@checkin/component-kit";
import { db } from "./lib/db";
import { InventoryProvisionalItemStatus, InventoryReceivedOrgEventStatus, ReceivedInventoryDeltaStatus } from "./lib/db/schema";
import { retryOrgEvent, retryProvisionalReconcile } from "./lib/services/orgEventConsumer";
import { getOrgId, getServices } from "./runtime";

const DELTA = "inventory delta";
const CATALOG_EVENT = "catalog event";
const PROVISIONAL = "provisional item";
const DONATION_KEY = /^donation:(\d+)$/;

/** A receipt's page, or for goods given without a receipt (`donation:<id>`), the manual in-kind gift's page. */
function deltaHref({ receiptId, sourceKey }: { receiptId: string | null; sourceKey: string }): string | null {
  if (receiptId) return `/receipts/${receiptId}`;
  const giftId = DONATION_KEY.exec(sourceKey)?.[1];
  return giftId ? `/donations/in-kind/manual/${giftId}` : null;
}

/**
 * Inventory deltas, catalog events, and pending provisionals whose stored catalog decision failed
 * to apply, each timed by its first failure.
 */
export async function stuckItems(): Promise<StuckItem[]> {
  const orgId = await getOrgId();
  const [deltas, events, provisionals] = await Promise.all([
    db.receivedInventoryDelta.findMany({ where: { orgId, status: ReceivedInventoryDeltaStatus.failed }, select: { sourceKey: true, receiptId: true, receivedAt: true, firstFailedAt: true } }),
    db.inventoryReceivedOrgEvent.findMany({ where: { orgId, status: InventoryReceivedOrgEventStatus.failed }, select: { id: true, receivedAt: true, firstFailedAt: true } }),
    db.inventoryProvisionalItem.findMany({ where: { orgId, status: InventoryProvisionalItemStatus.pending, reconcileFirstFailedAt: { not: null } }, select: { provisionalGtin13: true, reconcileFirstFailedAt: true } }),
  ]);
  return [
    ...deltas.map((d) => ({ id: d.receiptId ?? d.sourceKey, step: DELTA, href: deltaHref(d), failedAt: d.firstFailedAt ?? d.receivedAt })),
    ...events.map((e) => ({ id: String(e.id), step: CATALOG_EVENT, href: "/inventory/org-events", failedAt: e.firstFailedAt ?? e.receivedAt })),
    ...provisionals.flatMap((p) => (p.reconcileFirstFailedAt ? [{ id: p.provisionalGtin13, step: PROVISIONAL, href: "/inventory/provisional-items", failedAt: p.reconcileFirstFailedAt }] : [])),
  ];
}

/**
 * Runs the item's step once. Safe to repeat: the delta's "already applied" check, the event
 * ledger and the provisional's status checks hold. A step that fails again leaves the item stuck with
 * its first failure time and answers 409 with no error text; an item that is not stuck answers 404. A delta's id is its receipt id, or its `donation:<id>` source key when it has none.
 */
export async function retryStuckItem({ id, step }: { id: string; step: string }): Promise<void> {
  switch (step) {
    case DELTA: {
      const where = id.startsWith("donation:") ? { sourceKey: id, receiptId: null } : { receiptId: id };
      return getServices().receiptService.retryFailedDelta(await getOrgId(), where);
    }
    case CATALOG_EVENT:
      return retryOrgEvent(Number(id));
    case PROVISIONAL:
      return retryProvisionalReconcile(id);
    default:
      throw new ServiceError(404, `No step ${step} in local inventory`);
  }
}
