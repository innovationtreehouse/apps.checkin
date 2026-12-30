import {
  CompletedReceiptSchema,
  ResolvedInventoryDeltaSchema,
  type CompletedReceipt,
  type CompletedReceiptLineItem,
} from "@checkin/receipt-types";
import { apply } from "@checkin/lifecycle";
import { db, type Db } from "../db";
import type { ReceivedReceipt, ReceivedReceiptLineStatusRow } from "../db/schema";
import { getOrgId, ports } from "../runtime";
import { receivedReceiptMachine, type MoveActor } from "../workflows/received-receipt.machine";
import { parseStoredReceipt } from "./parse-receipt";
import { insertAuditEvent } from "./audit";
import { isInventoryLine } from "./legs";

export type ApplyResult =
  | { state: "resolved" }
  | { state: "apply_failed"; error: string }
  // A leg committed but its stamp failed: the receipt stays applying (lines locked) until a retry stamps it.
  | { state: "applying"; error: string };

/** How long a push's claim holds before another caller may take it over (a crashed push). */
export const APPLY_CLAIM_TTL_MS = 5 * 60_000;

export type LineResolution = { gtin13: string; isProvisional?: boolean; provisionalName?: string | null } | { nonInventory: true };

type LineStatusFields = Pick<ReceivedReceiptLineStatusRow, "recognitionStatus" | "assignedGtin13" | "provisionalItemGtin13" | "proposedName">;

/** A provisional part's name: the proposed name, else the receipt line's description. */
function provisionalName(proposedName: string | null | undefined, li: CompletedReceiptLineItem): string {
  return proposedName ?? li.description;
}

/** What receiving decided for a line, as the money side carries it; undefined while unresolved. */
export function lineResolution(ls: LineStatusFields | undefined): LineResolution | undefined {
  if (ls?.recognitionStatus === "provisional" && ls.provisionalItemGtin13) {
    return { gtin13: ls.provisionalItemGtin13, isProvisional: true, provisionalName: ls.proposedName };
  }
  if (ls?.recognitionStatus === "recognized" && ls.assignedGtin13) return { gtin13: ls.assignedGtin13 };
  if (ls?.recognitionStatus === "non_inventory") return { nonInventory: true };
  return undefined;
}

/** Stitch each resolved line's GTIN, or its non-inventory mark, onto the receipt sent as its money side (S2 / X9). */
export function buildExpenseReceipt(
  receipt: CompletedReceipt,
  resolve: (lineItem: CompletedReceiptLineItem) => LineResolution | undefined,
): CompletedReceipt {
  return {
    ...receipt,
    lineItems: receipt.lineItems.map((li) => {
      const resolved = resolve(li);
      if (!resolved) return li;
      // A non-inventory line is no catalog part, so any GTIN the receipt arrived with is dropped.
      if ("nonInventory" in resolved) return { ...li, gtin13: null, isProvisional: undefined, provisionalName: undefined, nonInventory: true };
      return resolved.isProvisional
        ? { ...li, gtin13: resolved.gtin13, isProvisional: true, provisionalName: provisionalName(resolved.provisionalName, li) }
        : { ...li, gtin13: resolved.gtin13 };
    }),
  };
}

/**
 * Canonical push-and-settle path: build apply items from persisted line
 * statuses, push the money side (expense, or donations for an in-kind receipt)
 * and the inventory delta in parallel, stamp each leg that succeeds, then
 * write the terminal state
 * (resolved / apply_failed) back to the receipt row.
 *
 * Does NOT write the intermediate "applying" state — callers are responsible
 * for that transition before invoking this function.
 *
 * Claims the receipt with a lease (`applyClaimedAt`) by conditional update, so
 * of concurrent callers only one pushes, and no transaction stays open across
 * the sinks. Returns null when another push holds a live claim or the receipt
 * is no longer `applying`, including when it stops being `applying` mid-push (a person closed it
 * out after a takeover) or another caller takes over the claim mid-push: only the claim's holder
 * writes the receipt's outcome. The claim is released when the push settles. A push that fails or
 * throws leaves the receipt stuck with its error and first failure time, for a person's Retry.
 */
export async function executePushAndSettle(
  receiptId: number,
  received: Pick<ReceivedReceipt, "id" | "orgId" | "receiptJson">,
  actorUserId?: number | null,
  actorUsername?: string | null,
): Promise<ApplyResult | null> {
  const claimedAt = new Date();
  const claim: Claim = { receiptId, orgId: received.orgId, claimedAt };
  const { count } = await db.receivedReceipt.updateMany({
    where: {
      id: receiptId,
      state: "applying",
      OR: [{ applyClaimedAt: null }, { applyClaimedAt: { lt: new Date(claimedAt.getTime() - APPLY_CLAIM_TTL_MS) } }],
    },
    data: { applyClaimedAt: claimedAt },
  });
  if (count !== 1) return null;
  try {
    return await pushAndSettle(claim, received, actorUserId, actorUsername);
  } catch (err) {
    await recordFailure(db, claim, err instanceof Error ? err.message : String(err)).catch(() => {});
    throw err;
  } finally {
    // Only our own claim: a caller that took over a stale one keeps its lease.
    await db.receivedReceipt.updateMany({
      where: { id: receiptId, applyClaimedAt: claimedAt },
      data: { applyClaimedAt: null },
    });
  }
}

/** Most stuck receipts one sweep pushes; the rest wait for the next run. */
export const STUCK_APPLY_SWEEP_CAP = 50;

// An unclaimed receipt waits out the TTL since its last write, so the sweep never takes one a person's apply is about to claim.
const unclaimedSince = (now: number) => {
  const stale = new Date(now - APPLY_CLAIM_TTL_MS);
  return { OR: [{ applyClaimedAt: null, updatedAt: { lt: stale } }, { applyClaimedAt: { lt: stale } }] };
};

/**
 * Cron backstop for receipts a crash left `applying` with no live push and no recorded failure.
 * Pushes each one untouched for the claim TTL, or with a stale claim, once, oldest first, up to the cap, through the same
 * lease as every other caller. A push that fails is stuck and left for a person's Retry. Returns
 * counts only.
 */
export async function sweepStuckApplying(): Promise<{
  resolved: number;
  failed: number;
  applying: number;
  skipped: number;
  errored: number;
}> {
  const rows = await db.receivedReceipt.findMany({
    where: {
      orgId: await getOrgId(),
      state: "applying",
      applyFirstFailedAt: null,
      ...unclaimedSince(Date.now()),
    },
    select: { id: true, orgId: true, receiptJson: true },
    orderBy: { id: "asc" },
    take: STUCK_APPLY_SWEEP_CAP,
  });
  const counts = { resolved: 0, failed: 0, applying: 0, skipped: 0, errored: 0 };
  for (const row of rows) {
    // One receipt's database error must not stop the rest of the sweep.
    const result = await executePushAndSettle(row.id, row).catch(() => ({ state: "errored" as const }));
    if (!result) counts.skipped++;
    else if (result.state === "apply_failed") counts.failed++;
    else counts[result.state]++;
  }
  return counts;
}

/** The push holding a receipt's lease: the receipt, its organisation and the claim time it wrote. */
type Claim = { receiptId: number; orgId: string; claimedAt: Date };

/** Sets a receipt's first failure time while none is set. */
async function stampFirstFailure(client: Db, receiptId: number): Promise<void> {
  await client.receivedReceipt.updateMany({ where: { id: receiptId, applyFirstFailedAt: null }, data: { applyFirstFailedAt: new Date() } });
}

/**
 * Records the error of a push that leaves the receipt `applying`, and its first failure time; false
 * when the push no longer owns the outcome.
 */
async function recordFailure(client: Db, claim: Claim, error: string, unconfirmed: { inventoryUnconfirmedAt?: Date } = {}): Promise<boolean> {
  const { count } = await client.receivedReceipt.updateMany({
    where: { id: claim.receiptId, state: "applying", applyClaimedAt: claim.claimedAt },
    data: { ...unconfirmed, validationNotes: error },
  });
  if (count !== 1) return false;
  await stampFirstFailure(client, claim.receiptId);
  return true;
}

/** Moves the receipt to a push's outcome with its audit row, only while this push holds the claim; false otherwise. */
async function settle(
  client: Db,
  claim: Claim,
  actor: MoveActor,
  outcome:
    | { event: "pushSucceeded"; with: { validationNotes: null; applyFirstFailedAt: null }; record: { eventType: "receipt_apply_succeeded" } }
    | { event: "pushFailed"; with: { validationNotes: string }; record: { eventType: "receipt_apply_failed"; details: string } },
): Promise<boolean> {
  const settled = await apply(client, receivedReceiptMachine, { id: claim.receiptId, orgId: claim.orgId }, outcome.event, {
    actor,
    where: { applyClaimedAt: claim.claimedAt },
    with: outcome.with,
    record: () => ({ orgId: claim.orgId, ...outcome.record }),
  });
  return settled.applied && settled.moved;
}

async function pushAndSettle(
  claim: Claim,
  received: Pick<ReceivedReceipt, "id" | "orgId" | "receiptJson">,
  actorUserId?: number | null,
  actorUsername?: string | null,
): Promise<ApplyResult | null> {
  const { receiptId } = claim;
  const actor = { actorUserId: actorUserId ?? null, actorUsername: actorUsername ?? null };
  await insertAuditEvent(db, {
    orgId: received.orgId,
    ...actor,
    eventType: "receipt_apply_started",
    receivedReceiptId: receiptId,
    fromState: "applying",
  });

  const parsed = parseStoredReceipt(received.receiptJson);
  if (!parsed.ok) return settleFailed(claim, actor, parsed.error);
  const receipt = parsed.receipt;

  const lineStatuses = await db.receivedReceiptLineStatus.findMany({
    where: { receivedReceiptId: receiptId },
  });
  const statusMap = new Map(lineStatuses.map((ls) => [ls.receiptLineItemId, ls]));

  const applyItems = receipt.lineItems
    .filter((li) => {
      const ls = statusMap.get(li.receiptLineItemId);
      return !!ls && isInventoryLine(ls);
    })
    .map((li) => {
      const ls = statusMap.get(li.receiptLineItemId)!;
      const isProvisional = ls.recognitionStatus === "provisional";
      return {
        lineItemId: li.receiptLineItemId,
        gtin13: isProvisional ? ls.provisionalItemGtin13! : ls.assignedGtin13!,
        // RAW receipt quantity — the receiving library multiplies by conversionFactor, or adds stockCount instead.
        quantityDelta: li.quantity,
        isDelayed: li.isDelayed,
        conversionFactor: ls.conversionFactor,
        conversionVersion: ls.conversionVersion,
        ...(ls.stockCount === null ? {} : { stockCount: ls.stockCount }),
        ...(isProvisional ? { isProvisional: true, provisionalName: provisionalName(ls.proposedName, li) } : {}),
      };
    });

  const moneyReceipt = buildExpenseReceipt(receipt, (li) => lineResolution(statusMap.get(li.receiptLineItemId)));

  const { expenseSink, donationSink, inventorySink } = ports();
  // A leg that already applied on an earlier attempt is not pushed again.
  const legs = await db.receivedReceipt.findUniqueOrThrow({
    where: { id: receiptId },
    select: { inventoryAppliedAt: true, expenseAppliedAt: true, donationAppliedAt: true },
  });
  const stamp = (data: { inventoryAppliedAt?: Date; expenseAppliedAt?: Date; donationAppliedAt?: Date }) =>
    db.receivedReceipt.update({ where: { id: receiptId }, data });

  const pushes: Array<{ leg: string; push: () => Promise<void> }> = [];
  const stampedLegs: string[] = [];
  let inventoryUnstamped = false;
  let moneyUnstamped = false;
  const stampMoney = async (data: { expenseAppliedAt?: Date; donationAppliedAt?: Date }) => {
    try {
      await stamp(data);
      stampedLegs.push(data.donationAppliedAt ? "donation" : "expense");
    } catch (err) {
      moneyUnstamped = true;
      throw err;
    }
  };
  // An in-kind receipt's money side goes to donations, never to expense.
  if (receipt.isInKind ? !legs.donationAppliedAt : !legs.expenseAppliedAt) {
    pushes.push({ leg: receipt.isInKind ? "Donation" : "Expense", push: async () => {
      const validated = CompletedReceiptSchema.parse(moneyReceipt);
      if (receipt.isInKind) {
        await donationSink.ingestInKind(validated);
        await stampMoney({ donationAppliedAt: new Date() });
      } else {
        await expenseSink.pushReceipt(validated);
        await stampMoney({ expenseAppliedAt: new Date() });
      }
    } });
  }
  if (applyItems.length > 0 && !legs.inventoryAppliedAt) {
    pushes.push({ leg: "Inventory", push: async () => {
      await inventorySink.applyDelta(
        ResolvedInventoryDeltaSchema.parse({
          receiptId: receipt.receiptId,
          orgId: received.orgId,
          retailer: receipt.vendorName,
          lineItems: applyItems,
        }),
      );
      try {
        await stamp({ inventoryAppliedAt: new Date() });
        stampedLegs.push("inventory");
      } catch (err) {
        inventoryUnstamped = true;
        throw err;
      }
    } });
  }

  // allSettled, so every leg's applied stamp is written before the receipt settles.
  const results = await Promise.allSettled(pushes.map(({ push }) => push()));
  // Each failure names its leg, so the reason says which part of the receipt didn't apply.
  const failures = results.flatMap((r, i) =>
    r.status === "rejected" ? [`${pushes[i].leg}: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`] : [],
  );
  const error = failures.join("; ");
  const result = failures.length === 0
    ? await settleResolved(claim, actor)
    // A sink took its leg but the stamp was lost: stay applying so lines stay locked and a retry re-sends the same payload, which the sinks dedupe.
    : inventoryUnstamped || moneyUnstamped
      ? await settleUnstamped(claim, actor, error, { inventoryUnstamped, moneyUnstamped })
      : await settleFailed(claim, actor, error);
  if (!result && stampedLegs.length > 0) await logLegsAppliedLate(receiptId, received.orgId, actor, stampedLegs);
  return result;
}

/** Records legs a sink took after the push lost the outcome: the receipt left `applying`, or another caller took over its claim. */
async function logLegsAppliedLate(receiptId: number, orgId: string, actor: MoveActor, legs: string[]): Promise<void> {
  const { state } = await db.receivedReceipt.findUniqueOrThrow({ where: { id: receiptId }, select: { state: true } });
  await insertAuditEvent(db, {
    orgId,
    ...actor,
    eventType: "receipt_applied_after_settle",
    receivedReceiptId: receiptId,
    fromState: state,
    toState: state,
    details: JSON.stringify({ legs }),
  });
}

async function settleResolved(claim: Claim, actor: MoveActor): Promise<ApplyResult | null> {
  const settled = await settle(db, claim, actor, {
    event: "pushSucceeded",
    with: { validationNotes: null, applyFirstFailedAt: null },
    record: { eventType: "receipt_apply_succeeded" },
  });
  return settled ? { state: "resolved" } : null;
}

async function settleUnstamped(
  claim: Claim,
  actor: MoveActor,
  error: string,
  unstamped: { inventoryUnstamped: boolean; moneyUnstamped: boolean },
): Promise<ApplyResult | null> {
  const settled = await db.$transaction(async (tx) => {
    if (!(await recordFailure(tx, claim, error, unstamped.inventoryUnstamped ? { inventoryUnconfirmedAt: new Date() } : {}))) return false;
    await insertAuditEvent(tx, {
      orgId: claim.orgId,
      ...actor,
      eventType: "receipt_apply_failed",
      receivedReceiptId: claim.receiptId,
      fromState: "applying",
      toState: "applying",
      details: JSON.stringify({ error, ...unstamped }),
    });
    return true;
  });
  return settled ? { state: "applying", error } : null;
}

async function settleFailed(claim: Claim, actor: MoveActor, error: string): Promise<ApplyResult | null> {
  const settled = await db.$transaction(async (tx) => {
    const moved = await settle(tx, claim, actor, {
      event: "pushFailed",
      with: { validationNotes: error },
      record: { eventType: "receipt_apply_failed", details: JSON.stringify({ error }) },
    });
    if (moved) await stampFirstFailure(tx, claim.receiptId);
    return moved;
  });
  return settled ? { state: "apply_failed", error } : null;
}
