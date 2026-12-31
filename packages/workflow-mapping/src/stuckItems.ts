import { ServiceError, type StuckItem } from "@checkin/component-kit";
import { db } from "./db";
import type { Prisma } from "./generated/prisma/client";
import { MATCHING_PENDING_REASON, type MatchingPendingReason } from "./db/schema";
import { executePushAndSettle } from "./lib/apply-receipt";
import { getOrgId, requireActor } from "./runtime";
import { retryFailedOrgEvent } from "./services/orgEventConsumer";
import { receiptService } from "./services/receiptService";

const APPLY = "apply" as const;
const CATALOG_EVENT = "catalog event" as const;
/** Every step `stuckItems` reports. */
export type MappingStuckStep = typeof APPLY | typeof CATALOG_EVENT;
// The error itself is shown only on the item's own page.
const FAILED_AGAIN = "The retry failed again; the item stays stuck";

/** A receipt whose apply failed, or one left applying with a recorded failure (a lost stamp, a push that threw). */
const STUCK_RECEIPT = { OR: [{ state: "apply_failed" }, { state: "applying", applyFirstFailedAt: { not: null } }] } satisfies Prisma.ReceivedReceiptWhereInput;

/** Stuck receipts and catalog events whose reaction failed, each timed by its first failure. */
export async function stuckItems(): Promise<StuckItem<MappingStuckStep>[]> {
  const orgId = await getOrgId();
  const [receipts, events] = await Promise.all([
    db.receivedReceipt.findMany({ where: { orgId, ...STUCK_RECEIPT }, select: { receiptId: true, state: true, applyFirstFailedAt: true, updatedAt: true } }),
    db.workflowFailedOrgEvent.findMany({ where: { orgId }, select: { id: true, failedAt: true } }),
  ]);
  return [
    ...receipts.map((r) => ({
      id: r.receiptId,
      step: APPLY,
      href: `/inventory/receiving/${r.receiptId}`,
      failedAt: r.applyFirstFailedAt ?? r.updatedAt,
      // Only an apply_failed receipt can be closed out by hand.
      ...(r.state === "apply_failed" ? { settledOnPage: true as const } : {}),
    })),
    ...events.map((e) => ({ id: String(e.id), step: CATALOG_EVENT, href: null, failedAt: e.failedAt })),
  ];
}

const MAPPING_QUEUE = "/inventory/receiving?queue=mapping";
const CATALOG_REASONS: MatchingPendingReason[] = ["catalog_unavailable", "catalog_settings"];

/** Receipts in Matching pending because of a catalog error, one line per reason, each linking to the mapping queue. */
export async function problemNotices(): Promise<{ text: string; href: string }[]> {
  const groups = await db.receivedReceipt.groupBy({
    by: ["matchingPendingReason"],
    where: { orgId: await getOrgId(), matchingPendingSince: { not: null } },
    _count: { _all: true },
  });
  const counts = new Map<string, number>();
  for (const g of groups) {
    // The receipt page reads a pending receipt with no reason as a catalog outage.
    const reason = g.matchingPendingReason ?? "catalog_unavailable";
    counts.set(reason, (counts.get(reason) ?? 0) + g._count._all);
  }
  return CATALOG_REASONS.filter((r) => counts.get(r)).map((r) => ({
    text: `Receipts in Matching pending because ${MATCHING_PENDING_REASON[r]}: ${counts.get(r)}`,
    href: MAPPING_QUEUE,
  }));
}

/**
 * Runs the item's step once. Safe to repeat: the apply claim and each leg's applied stamp, and the
 * event ledger, hold. A step that fails again answers 409 and leaves the item stuck with its first
 * failure time; one that is not stuck answers 404.
 */
export async function retryStuckItem({ id, step }: { id: string; step: string }): Promise<void> {
  switch (step) {
    case APPLY: {
      const received = await db.receivedReceipt.findFirst({ where: { receiptId: id, orgId: await getOrgId(), ...STUCK_RECEIPT } });
      if (!received) throw new ServiceError(404, "No stuck apply for this receipt");
      const actor = await requireActor();
      await receiptService.retryApply(received.id);
      const result = await executePushAndSettle(received.id, received, actor.id, actor.name);
      if (!result) throw new ServiceError(409, "Receipt is already being applied");
      if (result.state !== "resolved") throw new ServiceError(409, FAILED_AGAIN);
      return;
    }
    case CATALOG_EVENT:
      if ((await retryFailedOrgEvent(Number(id))) === "failed") throw new ServiceError(409, FAILED_AGAIN);
      return;
    default:
      throw new ServiceError(404, `No step ${step} in workflow mapping`);
  }
}
