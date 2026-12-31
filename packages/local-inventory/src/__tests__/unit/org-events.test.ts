/**
 * S5 consumer: the post-commit handler records each event in the ledger once, and the catch-up
 * sweep reads every catalog event not yet in the ledger, whatever ids have been received since.
 * Real Postgres; describeDb skips without one.
 */
import { apply } from "@checkin/lifecycle";
import { backendPid, waitersBehind } from "@checkin/pg-test-harness";
import { beforeEach, expect, it, vi } from "vitest";
import { describeDb, unsealed } from "../helpers/db";
import { db } from "../../lib/db/index";
import { InventoryProvisionalItemStatus } from "../../lib/db/schema";
import type { CatalogEventSource, OrgEventRecord } from "../../contract";
import { configureLocalInventory, getServices } from "../../runtime";
import { catchUpOrgEvents, orgEventConsumer } from "../../lib/services/orgEventConsumer";
import { provisionalItemMachine } from "../../workflows/provisional-item.machine";
import { setupIntegrationDb } from "../helpers/setup";
import { TEST_ORG_ID, TEST_ORG_ID_2 } from "../helpers/seed";

setupIntegrationDb();

const PROV = "2000000000015";
const PROV_2 = "2000000000022";
const REAL = "0000000000017";

function event(id: number, eventType: string, body: Record<string, unknown>, orgId = TEST_ORG_ID): OrgEventRecord {
  return { id, orgId, eventType, payload: JSON.stringify({ version: 1, ...body }), createdAt: new Date() };
}
const approved = (id: number, orgId?: string) =>
  event(id, "provisional_approved", { provisionalGtin13: PROV, realGtin13: REAL, name: "Widget" }, orgId);
const rejected = (id: number) => event(id, "provisional_rejected", { provisionalGtin13: PROV_2, rejectionReason: "dup" });

function configure(catalogEventSource?: CatalogEventSource) {
  configureLocalInventory({
    auth: { getPrincipal: async () => null },
    org: async () => ({ id: TEST_ORG_ID, name: "Org One" }),
    catalogEventSource,
  });
}

const resolution = (gtin: string) => db.inventoryProvisionalResolution.findFirst({ where: { orgId: TEST_ORG_ID, provisionalGtin13: gtin } });

beforeEach(() => configure());

describeDb("S5 handler", () => {
  it("records a resolution and a processed ledger row, once", async () => {
    await orgEventConsumer.onOrgEvents([approved(5)]);
    await orgEventConsumer.onOrgEvents([approved(5)]);

    expect(await resolution(PROV)).toMatchObject({ realGtin13: REAL });
    expect(await db.inventoryReceivedOrgEvent.findMany()).toMatchObject([{ id: 5, status: "processed" }]);
  });

  it("records an event that decides no provisional as processed and changes nothing", async () => {
    await orgEventConsumer.onOrgEvents([event(5, "conversion_challenge_rejected", { challengeId: 1, itemReferenceId: 2, proposedFactor: 3 })]);

    expect(await db.inventoryReceivedOrgEvent.findMany()).toMatchObject([{ id: 5, status: "processed", failureReason: null }]);
    expect(await db.inventoryProvisionalResolution.count()).toBe(0);
  });

  it("records a payload that breaks the contract as failed, with its error and first failure time", async () => {
    await orgEventConsumer.onOrgEvents([event(6, "provisional_approved", { provisionalGtin13: PROV, realGtin13: 123 })]);
    const row = await db.inventoryReceivedOrgEvent.findFirst({ where: { id: 6 } });
    expect(row).toMatchObject({ status: "failed" });
    expect(row?.failureReason).toBeTruthy();
    expect(row?.firstFailedAt).toBeInstanceOf(Date);
  });

  it("skips an event for another org without recording it", async () => {
    await orgEventConsumer.onOrgEvents([approved(7, TEST_ORG_ID_2)]);
    expect(await db.inventoryReceivedOrgEvent.count()).toBe(0);
  });

  it("keeps a processed row processed when an overlapping consumer's reaction fails", async () => {
    const service = getServices().provisionalItemService;
    const spy = vi.spyOn(service, "rejectProvisional").mockImplementationOnce(async () => {
      await orgEventConsumer.onOrgEvents([rejected(9)]);
      throw new Error("Provisional item was already resolved");
    });

    try {
      await orgEventConsumer.onOrgEvents([rejected(9)]);
    } finally {
      spy.mockRestore();
    }

    expect(await db.inventoryReceivedOrgEvent.findFirst({ where: { id: 9 } })).toMatchObject({ status: "processed", failureReason: null });
  });
});

describeDb("S5 reject racing a reconcile", () => {
  it("records the reject as processed when a reconcile claimed the provisional first", async () => {
    const { id } = await db.inventoryProvisionalItem.create({
      data: { orgId: TEST_ORG_ID, provisionalGtin13: PROV_2, name: "Widget", usageBehavior: "Unknown" },
    });

    // The reconcile holds its claim uncommitted while the call-out reads the row as pending.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let claimed!: (pid: number) => void;
    const isClaimed = new Promise<number>((r) => (claimed = r));
    const reconcile = db.$transaction(async (tx) => {
      await apply(tx, provisionalItemMachine, { id, orgId: TEST_ORG_ID }, "reject", { record: "none" });
      claimed(await backendPid(tx));
      await gate;
    });
    const reconcilePid = await isClaimed;
    const callOut = orgEventConsumer.onOrgEvents([rejected(10)]);
    try {
      await waitersBehind(db, reconcilePid);
    } finally {
      release();
      await reconcile;
    }
    await callOut;

    expect(await db.inventoryReceivedOrgEvent.findFirst({ where: { id: 10 } })).toMatchObject({ status: "processed", failureReason: null });
    expect(await db.provisionalItemLog.count({ where: { eventType: "rejected" } })).toBe(0);
  });
});

describeDb("S5 catch-up", () => {
  it("records that no catalog is connected with the inert event source", async () => {
    expect(await catchUpOrgEvents()).toEqual({ processed: 0, duplicate: 0, failed: 0, skipped: 0, reconciled: 0, reconcileFailed: 0, unprocessed: 0, unreadable: false, notConnected: true });
  });

  it("consumes an event that committed after a higher id was already received", async () => {
    // Event 21 committed and was consumed first; event 20 committed after it.
    await orgEventConsumer.onOrgEvents([rejected(21)]);
    configure({ eventsSince: async (_org, after) => [approved(20), rejected(21)].filter((e) => e.id > after) });

    expect(await catchUpOrgEvents()).toEqual({ processed: 1, duplicate: 0, failed: 0, skipped: 0, reconciled: 0, reconcileFailed: 0, unprocessed: 0, unreadable: false });

    expect(await resolution(PROV)).toMatchObject({ realGtin13: REAL });
    expect(await db.inventoryReceivedOrgEvent.count({ where: { status: "processed" } })).toBe(2);
  });
});

/** Serves `events` a page at a time, oldest first, as the catalog's replay read does. */
function pagedSource(events: OrgEventRecord[], pageSize = 2): CatalogEventSource {
  return { eventsSince: async (_org, after) => events.filter((e) => e.id > after).slice(0, pageSize) };
}

describeDb("S5 catch-up: a verdict far behind the newest received id", () => {
  it("applies it however many later ids were received, across pages", async () => {
    await unsealed().inventoryProvisionalItem.create({
      data: { provisionalGtin13: PROV, name: "Widget", usageBehavior: "Unknown", orgId: TEST_ORG_ID, status: "pending" },
    });
    await orgEventConsumer.onOrgEvents([rejected(1000)]);
    const later = Array.from({ length: 5 }, (_, i) => rejected(900 + i));
    configure(pagedSource([approved(5), ...later, rejected(1000)]));

    await catchUpOrgEvents();

    expect(await db.inventoryProvisionalItem.findFirst({ where: { provisionalGtin13: PROV } })).toMatchObject({ status: "approved", resolvedToGtin13: REAL });
  });
});

describeDb("S5 catch-up: first run over an empty ledger", () => {
  const P_APPROVED = "2000000000039";
  const P_MAPPED_RESOLVED = "2000000000046";
  const P_MAPPED_OPEN = "2000000000053";
  const P_REJECTED = "2000000000060";
  const REAL_2 = "0000000000024";
  const REAL_3 = "0000000000031";

  const state = async () => ({
    items: await db.orgItem.findMany({ orderBy: { gtin13: "asc" } }),
    provisionals: await db.inventoryProvisionalItem.findMany({ orderBy: { id: "asc" } }),
    conflicts: await db.inventoryMergeConflict.findMany({ orderBy: { id: "asc" } }),
    inventoryLog: await db.inventoryLog.count(),
    provisionalLog: await db.provisionalItemLog.count(),
  });

  it("changes no stock and no status", async () => {
    const reviewed = (provisionalGtin13: string, status: InventoryProvisionalItemStatus, resolvedToGtin13: string | null) => ({
      provisionalGtin13, name: "Widget", usageBehavior: "Unknown", orgId: TEST_ORG_ID, status, resolvedToGtin13,
    });
    await unsealed().inventoryProvisionalItem.createMany({
      data: [
        reviewed(P_APPROVED, InventoryProvisionalItemStatus.approved, REAL),
        reviewed(P_MAPPED_RESOLVED, InventoryProvisionalItemStatus.mapped_to_existing, REAL_2),
        reviewed(P_MAPPED_OPEN, InventoryProvisionalItemStatus.mapped_to_existing, REAL_3),
        reviewed(P_REJECTED, InventoryProvisionalItemStatus.rejected, null),
      ],
    });
    await db.orgItem.createMany({
      data: [
        { orgId: TEST_ORG_ID, gtin13: REAL, existingQuantity: 5 },
        { orgId: TEST_ORG_ID, gtin13: REAL_2, existingQuantity: 7 },
        { orgId: TEST_ORG_ID, gtin13: REAL_3, existingQuantity: 6 },
        { orgId: TEST_ORG_ID, gtin13: P_MAPPED_OPEN, existingQuantity: 4 },
        { orgId: TEST_ORG_ID, gtin13: P_REJECTED, existingQuantity: 2 },
      ],
    });
    await unsealed().inventoryMergeConflict.createMany({
      data: [
        { orgId: TEST_ORG_ID, provisionalGtin13: P_MAPPED_RESOLVED, realGtin13: REAL_2, conflictType: "uom_mismatch", sourceEventId: 2, status: "resolved" },
        { orgId: TEST_ORG_ID, provisionalGtin13: P_MAPPED_OPEN, realGtin13: REAL_3, conflictType: "uom_mismatch", sourceEventId: 3 },
      ],
    });
    const before = await state();
    const mapped = (id: number, provisionalGtin13: string, realGtin13: string) =>
      event(id, "provisional_mapped_to_existing", { provisionalGtin13, realGtin13, conversionFactor: 12 });
    configure(
      pagedSource([
        event(1, "provisional_approved", { provisionalGtin13: P_APPROVED, realGtin13: REAL, name: "Widget", conversionFactor: 12 }),
        mapped(2, P_MAPPED_RESOLVED, REAL_2),
        mapped(3, P_MAPPED_OPEN, REAL_3),
        event(4, "provisional_rejected", { provisionalGtin13: P_REJECTED, rejectionReason: "dup" }),
      ]),
    );

    expect(await catchUpOrgEvents()).toMatchObject({ processed: 4, failed: 0, reconciled: 0 });

    expect(await state()).toEqual(before);
  });
});

describeDb("S5 catch-up: what it leaves", () => {
  const malformed = (id: number) => event(id, "provisional_approved", { provisionalGtin13: PROV, realGtin13: 123 });

  it("still reconciles when the catalog can't be read", async () => {
    await orgEventConsumer.onOrgEvents([approved(5)]);
    await unsealed().inventoryProvisionalItem.create({
      data: { provisionalGtin13: PROV, name: "Widget", usageBehavior: "Unknown", orgId: TEST_ORG_ID, status: "pending" },
    });
    configure({ eventsSince: async () => { throw new Error("catalog down"); } });

    expect(await catchUpOrgEvents()).toMatchObject({ unreadable: true, reconciled: 1 });
  });

  it("leaves events that don't fit this run for the next", async () => {
    configure(pagedSource([malformed(1), malformed(2), rejected(3)]));

    expect(await catchUpOrgEvents(2)).toMatchObject({ failed: 2, unprocessed: 1 });
    expect(await db.inventoryReceivedOrgEvent.count({ where: { id: 3 } })).toBe(0);
  });

  it("never retries a failed event: it waits for Retry with its first failure time", async () => {
    await orgEventConsumer.onOrgEvents([malformed(1)]);
    const before = await db.inventoryReceivedOrgEvent.findFirst({ where: { id: 1 } });
    configure(pagedSource([malformed(1), rejected(2)]));

    expect(await catchUpOrgEvents()).toMatchObject({ processed: 1, failed: 0 });

    expect(await db.inventoryReceivedOrgEvent.findFirst({ where: { id: 1 } })).toEqual(before);
  });

  it("drains a capped sweep over later runs", async () => {
    configure(pagedSource([rejected(1), rejected(2), rejected(3)]));

    expect(await catchUpOrgEvents(2)).toMatchObject({ processed: 2, unprocessed: 1 });
    expect(await catchUpOrgEvents(2)).toMatchObject({ processed: 1, unprocessed: 0 });
  });

  it("finishes the sweep when a ledger write throws, and reads that event again next run", async () => {
    const spy = vi.spyOn(db.inventoryReceivedOrgEvent, "createMany").mockRejectedValueOnce(new Error("db blip"));
    configure(pagedSource([rejected(1), rejected(2)]));
    try {
      expect(await catchUpOrgEvents()).toMatchObject({ failed: 1, processed: 1 });
    } finally {
      spy.mockRestore();
    }
    expect(await catchUpOrgEvents()).toMatchObject({ processed: 1 });
  });
});

describeDb("S5 catch-up: stored resolutions", () => {
  async function pendingProvisionalWithStock(quantity: number) {
    await unsealed().inventoryProvisionalItem.create({
      data: { provisionalGtin13: PROV, name: "Widget", usageBehavior: "Unknown", orgId: TEST_ORG_ID, status: "pending" },
    });
    await db.orgItem.create({ data: { orgId: TEST_ORG_ID, gtin13: PROV, existingQuantity: quantity, desiredQuantity: 0 } });
  }
  const qty = async (gtin13: string) =>
    (await db.orgItem.findFirst({ where: { orgId: TEST_ORG_ID, gtin13 } }))?.existingQuantity ?? null;

  it("merges a pending provisional whose resolution arrived before it, once", async () => {
    // The resolution is stored with no provisional row; the reconcile after the creating commit never ran.
    await orgEventConsumer.onOrgEvents([approved(5)]);
    await pendingProvisionalWithStock(3);

    expect(await catchUpOrgEvents()).toMatchObject({ reconciled: 1 });
    expect(await db.inventoryProvisionalItem.findFirst({ where: { provisionalGtin13: PROV } })).toMatchObject({
      status: "approved",
      resolvedToGtin13: REAL,
    });
    expect(await qty(REAL)).toBe(3);
    expect(await qty(PROV)).toBeNull();

    expect(await catchUpOrgEvents()).toMatchObject({ reconciled: 0 });
    expect(await qty(REAL)).toBe(3);
  });

  it("rejects a pending provisional whose rejection arrived before it, keeping its stock, once", async () => {
    await orgEventConsumer.onOrgEvents([event(5, "provisional_rejected", { provisionalGtin13: PROV, rejectionReason: "dup" })]);
    await pendingProvisionalWithStock(3);

    expect(await catchUpOrgEvents()).toMatchObject({ reconciled: 1, reconcileFailed: 0 });
    expect(await db.inventoryProvisionalItem.findFirst({ where: { provisionalGtin13: PROV } })).toMatchObject({
      status: "rejected",
      rejectionReason: "dup",
    });
    expect(await qty(PROV)).toBe(3);

    expect(await catchUpOrgEvents()).toMatchObject({ reconciled: 0 });
  });

  it("maps a pending provisional whose mapping arrived before it onto the real item, once", async () => {
    await orgEventConsumer.onOrgEvents([event(5, "provisional_mapped_to_existing", { provisionalGtin13: PROV, realGtin13: REAL, conversionFactor: 1 })]);
    await pendingProvisionalWithStock(3);
    await db.orgItem.create({ data: { orgId: TEST_ORG_ID, gtin13: REAL, existingQuantity: 7 } });

    expect(await catchUpOrgEvents()).toMatchObject({ reconciled: 1, reconcileFailed: 0 });
    expect(await db.inventoryProvisionalItem.findFirst({ where: { provisionalGtin13: PROV } })).toMatchObject({
      status: "mapped_to_existing",
      resolvedToGtin13: REAL,
    });
    expect(await qty(REAL)).toBe(10);
    expect(await qty(PROV)).toBeNull();

    expect(await catchUpOrgEvents()).toMatchObject({ reconciled: 0 });
    expect(await qty(REAL)).toBe(10);
  });

  it("leaves a provisional whose decision is held by a failed event for that event's Retry", async () => {
    // The handler stores the resolution before the merge, so a merge that throws leaves both behind.
    await pendingProvisionalWithStock(3);
    await db.inventoryProvisionalResolution.create({ data: { orgId: TEST_ORG_ID, provisionalGtin13: PROV, kind: "approved", realGtin13: REAL, sourceEventId: 5 } });
    await db.inventoryReceivedOrgEvent.create({ data: { id: 5, orgId: TEST_ORG_ID, eventType: "provisional_approved", payload: approved(5).payload, receivedAt: new Date(), status: "failed", failureReason: "boom", firstFailedAt: new Date() } });
    const reconcile = vi.spyOn(getServices().provisionalItemService, "reconcileProvisionalOnCreate");

    try {
      expect(await catchUpOrgEvents()).toMatchObject({ reconciled: 0, reconcileFailed: 0 });
      expect(reconcile).not.toHaveBeenCalled();
      expect(await db.inventoryProvisionalItem.findFirst({ where: { provisionalGtin13: PROV } })).toMatchObject({ status: "pending", reconcileFirstFailedAt: null });
    } finally {
      reconcile.mockRestore();
    }
  });

  it("leaves a pending provisional with no resolution alone", async () => {
    await pendingProvisionalWithStock(2);

    expect(await catchUpOrgEvents()).toMatchObject({ reconciled: 0 });
    expect(await db.inventoryProvisionalItem.findFirst({ where: { provisionalGtin13: PROV } })).toMatchObject({ status: "pending" });
    expect(await qty(PROV)).toBe(2);
  });

  it("records a reconcile that throws, and later runs leave it for Retry", async () => {
    await orgEventConsumer.onOrgEvents([approved(5)]);
    await pendingProvisionalWithStock(3);
    const spy = vi.spyOn(getServices().provisionalItemService, "reconcileProvisionalOnCreate").mockRejectedValueOnce(new Error("boom"));
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      expect(await catchUpOrgEvents()).toMatchObject({ reconciled: 0, reconcileFailed: 1 });
      const failed = await db.inventoryProvisionalItem.findFirst({ where: { provisionalGtin13: PROV } });
      expect(failed).toMatchObject({ status: "pending", reconcileLastError: "boom" });
      expect(failed?.reconcileFirstFailedAt).toBeInstanceOf(Date);

      expect(await catchUpOrgEvents()).toMatchObject({ reconciled: 0, reconcileFailed: 0 });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(await qty(PROV)).toBe(3);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("goes on past a failure it can't record, and tries that provisional again next run", async () => {
    await orgEventConsumer.onOrgEvents([approved(5), rejected(6)]);
    await pendingProvisionalWithStock(3);
    await unsealed().inventoryProvisionalItem.create({ data: { provisionalGtin13: PROV_2, name: "Gadget", usageBehavior: "Unknown", orgId: TEST_ORG_ID, status: "pending" } });
    const status = async (gtin: string) => (await db.inventoryProvisionalItem.findFirst({ where: { provisionalGtin13: gtin } }))?.status;
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(getServices().provisionalItemService, "reconcileProvisionalOnCreate").mockRejectedValueOnce(new Error("boom"));
    vi.spyOn(db.inventoryProvisionalItem, "updateMany").mockRejectedValueOnce(new Error("db blip"));

    try {
      expect(await catchUpOrgEvents()).toMatchObject({ reconciled: 1, reconcileFailed: 1 });
      expect(await status(PROV)).toBe("pending");
      expect(await status(PROV_2)).toBe("rejected");

      expect(await catchUpOrgEvents()).toMatchObject({ reconciled: 1, reconcileFailed: 0 });
      expect(await status(PROV)).toBe("approved");
      expect(await qty(REAL)).toBe(3);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
