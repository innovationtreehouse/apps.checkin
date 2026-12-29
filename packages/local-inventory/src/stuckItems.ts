import { ServiceError, type StuckItem } from "@checkin/component-kit";
import { db } from "./lib/db";
import { InventoryProvisionalItemStatus, InventoryReceivedOrgEventStatus, ReceivedInventoryDeltaStatus } from "./lib/db/schema";
import { retryOrgEvent, retryProvisionalReconcile } from "./lib/services/orgEventConsumer";
import { getOrgId, getServices } from "./runtime";

const DELTA = "inventory delta" as const;
const CATALOG_EVENT = "catalog event" as const;
const PROVISIONAL = "provisional item" as const;
/** Every step `stuckItems` reports. */
export type InventoryStuckStep = typeof DELTA | typeof CATALOG_EVENT | typeof PROVISIONAL;
const DONATION_KEY = /^donation:(\d+)$/;

/** The manual in-kind gift's page, for goods given without a receipt (`donation:<id>`). */
function deltaHref(sourceKey: string): string | null {
  const giftId = DONATION_KEY.exec(sourceKey)?.[1];
  return giftId ? `/donations/in-kind/manual/${giftId}` : null;
}

/**
 * Gifts' inventory deltas, catalog events, and pending provisionals whose stored catalog decision failed
 * to apply, each timed by its first failure. A receipt's failed delta is left out: receiving lists,
 * retries and closes out the receipt.
 */
export async function stuckItems(): Promise<StuckItem<InventoryStuckStep>[]> {
  const orgId = await getOrgId();
  const [deltas, events, provisionals] = await Promise.all([
    db.receivedInventoryDelta.findMany({ where: { orgId, status: ReceivedInventoryDeltaStatus.failed, receiptId: null }, select: { sourceKey: true, receivedAt: true, firstFailedAt: true } }),
    db.inventoryReceivedOrgEvent.findMany({ where: { orgId, status: InventoryReceivedOrgEventStatus.failed }, select: { id: true, receivedAt: true, firstFailedAt: true } }),
    db.inventoryProvisionalItem.findMany({ where: { orgId, status: InventoryProvisionalItemStatus.pending, reconcileFirstFailedAt: { not: null } }, select: { provisionalGtin13: true, reconcileFirstFailedAt: true } }),
  ]);
  return [
    ...deltas.map((d) => ({ id: d.sourceKey, step: DELTA, href: deltaHref(d.sourceKey), failedAt: d.firstFailedAt ?? d.receivedAt })),
    ...events.map((e) => ({ id: String(e.id), step: CATALOG_EVENT, href: "/inventory/org-events", failedAt: e.firstFailedAt ?? e.receivedAt })),
    ...provisionals.flatMap((p) => (p.reconcileFirstFailedAt ? [{ id: p.provisionalGtin13, step: PROVISIONAL, href: "/inventory/provisional-items", failedAt: p.reconcileFirstFailedAt }] : [])),
  ];
}

/**
 * Runs the item's step once. Safe to repeat: the delta's "already applied" check, the event
 * ledger and the provisional's status checks hold. A step that fails again leaves the item stuck with
 * its first failure time and answers 409 with no error text; an item that is not stuck answers 404,
 * and so does a receipt's delta. A delta's id is its `donation:<id>` source key.
 */
export async function retryStuckItem({ id, step }: { id: string; step: string }): Promise<void> {
  switch (step) {
    case DELTA:
      return getServices().receiptService.retryFailedDelta(await getOrgId(), { sourceKey: id, receiptId: null });
    case CATALOG_EVENT:
      return retryOrgEvent(Number(id));
    case PROVISIONAL:
      return retryProvisionalReconcile(id);
    default:
      throw new ServiceError(404, `No step ${step} in local inventory`);
  }
}
