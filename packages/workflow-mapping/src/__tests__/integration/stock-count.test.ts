/** Part-unit quantities and typed stock counts: what loads by itself, what waits in review, and what each push target gets. */
import { beforeEach, expect, it } from "vitest";
import type { CatalogReader } from "../../contract";
import { db } from "../../db";
import { AssociateBodySchema, lineItemService } from "../../services/lineItemService";
import { orgEventConsumer } from "../../services/orgEventConsumer";
import { ingestReceipt } from "../../services/receiptIntakeService";
import { receiptService } from "../../services/receiptService";
import { describeDb, placeIn } from "../helpers/db";
import { MANAGER, TEST_ORG_ID, buildReceiptPayload, clearAll, configure, makeLineStatus, makeReceipt, recordingSinks } from "../helpers/setup";

const GTIN = "0000000000017";
const OTHER_GTIN = "0000000000024";
const PROV = "2000000000015";
const noRef = { exists: false, gtin13: null, id: null, conversionFactor: 1, conversionVersion: 1 };

let sinks: ReturnType<typeof recordingSinks>;

/** A catalog that recognizes every line at `conversionFactor`. */
function catalogReader(conversionFactor: number): CatalogReader {
  return {
    lookupItems: async (_retailer, lookups) => lookups.map((l) => ({ index: l.index, gtin13: GTIN, itemReferenceId: 1, conversionFactor, conversionVersion: 1 })),
    checkReferences: async () => ({ mfr_part: noRef, retailer_part: noRef, mfr_desc: noRef, wouldCreateNewReference: false }),
    getOrgProvisionalItem: async () => null,
    searchOrgProvisionalItems: async () => [],
    getActiveItem: async (gtin13) => ({ gtin13, name: "Fabric" }),
  };
}
const catalogSubmissions = {
  proposeItemReference: async () => ({ id: 1 }),
  reportConflict: async () => ({ id: 2 }),
  allocateProvisionalGtin: async () => PROV,
  proposeProvisionalItem: async () => undefined,
};

const useFactor = (conversionFactor: number) => configure({ ...sinks, catalogReader: catalogReader(conversionFactor), catalogSubmissions });

beforeEach(async () => {
  await clearAll();
  sinks = recordingSinks();
  useFactor(3);
});

const lineOf = (receivedReceiptId: number, receiptLineItemId = 1) =>
  db.receivedReceiptLineStatus.findFirstOrThrow({ where: { receivedReceiptId, receiptLineItemId } });
const line = (id: number) => db.receivedReceiptLineStatus.findUniqueOrThrow({ where: { id } });
const state = async (id: number) => (await db.receivedReceipt.findUniqueOrThrow({ where: { id } })).state;
const countEvents = async () =>
  (await db.workflowAuditLog.findMany({ where: { eventType: "line_count_set" }, orderBy: { id: "asc" } })).map((e) => ({ by: e.actorUserId, ...JSON.parse(e.details ?? "{}") }));

/** A receipt in review with a matched line 1 and an unrecognized line 2 that keeps it there. */
async function heldReceipt(over: { quantity?: number; stockCount?: number; conversionFactor?: number } = {}) {
  const r = await makeReceipt({ lineCount: 2, quantity: over.quantity ?? 2.5 });
  const matched = await makeLineStatus(r.id, { assignedGtin13: GTIN, conversionFactor: over.conversionFactor ?? 3, stockCount: over.stockCount });
  const open = await makeLineStatus(r.id, { receiptLineItemId: 2, recognitionStatus: "unrecognized" });
  return { r, matched, open };
}

describeDb("a recognized receipt with a part-unit quantity", () => {
  it("loads by itself when quantity × factor is whole", async () => {
    useFactor(36);
    const { id, state: arrived } = await ingestReceipt(buildReceiptPayload({ quantity: 2.5 }));
    expect(arrived).toBe("resolved");
    expect(await state(id)).toBe("resolved");
    expect(sinks.calls.inventory[0].lineItems).toEqual([expect.objectContaining({ quantityDelta: 2.5, conversionFactor: 36 })]);
    expect(sinks.calls.inventory[0].lineItems[0]).not.toHaveProperty("stockCount");
  });

  it("waits in review when it isn't, then loads the confirmed count and gives money the receipt's own quantity and prices", async () => {
    const payload = buildReceiptPayload({ quantity: 2.5 });
    const { id, state: arrived } = await ingestReceipt(payload);
    expect(arrived).toBe("pending_review");
    expect(sinks.calls.inventory).toHaveLength(0);
    expect(sinks.calls.expense).toHaveLength(0);
    await expect(receiptService.proceed(id)).rejects.toMatchObject({ message: expect.stringContaining("1 line item(s) still need a stock count") });

    await lineItemService.associateGtin(id, (await lineOf(id)).id, { gtin13: GTIN, conversionFactor: 3, stockCount: 8 });

    expect(await state(id)).toBe("resolved");
    expect(sinks.calls.inventory[0].lineItems).toEqual([expect.objectContaining({ quantityDelta: 2.5, conversionFactor: 3, stockCount: 8 })]);
    expect(sinks.calls.expense[0].lineItems[0]).toMatchObject({ quantity: 2.5, unitPriceCents: 10, totalPriceCents: 10 });
    expect(sinks.calls.expense[0].lineItems[0]).not.toHaveProperty("stockCount");
    expect(await countEvents()).toEqual([{ by: MANAGER.id, from: null, to: 8 }]);
  });

  it("waits for a count of 6.002 at one unit each", async () => {
    useFactor(1);
    const { id } = await ingestReceipt(buildReceiptPayload({ quantity: 6.002 }));
    expect(await state(id)).toBe("pending_review");
    await lineItemService.associateGtin(id, (await lineOf(id)).id, { gtin13: GTIN, conversionFactor: 1, stockCount: 6 });
    expect(await state(id)).toBe("resolved");
    expect(sinks.calls.inventory[0].lineItems[0]).toMatchObject({ quantityDelta: 6.002, stockCount: 6 });
  });

  it("loads the other goods once the line is marked not inventory", async () => {
    const payload = buildReceiptPayload({ lineCount: 2 });
    payload.lineItems[0].quantity = 2.5;
    const { id } = await ingestReceipt(payload);
    expect(await state(id)).toBe("pending_review");
    await lineItemService.markNonInventory(id, (await lineOf(id)).id);
    expect(await state(id)).toBe("resolved");
    expect(sinks.calls.inventory[0].lineItems).toEqual([expect.objectContaining({ lineItemId: 2, quantityDelta: 1, conversionFactor: 3 })]);
  });
});

describeDb("a typed stock count", () => {
  it("is taken on a line whose result is already whole, and cleared when saved without one", async () => {
    const { r, matched } = await heldReceipt({ quantity: 2 });
    await lineItemService.associateGtin(r.id, matched.id, { gtin13: GTIN, conversionFactor: 3, stockCount: 5 });
    expect((await line(matched.id)).stockCount).toBe(5);
    await lineItemService.associateGtin(r.id, matched.id, { gtin13: GTIN, conversionFactor: 3, stockCount: 4 });
    await lineItemService.associateGtin(r.id, matched.id, { gtin13: GTIN, conversionFactor: 3 });
    expect((await line(matched.id)).stockCount).toBeNull();
    expect(await countEvents()).toEqual([
      { by: MANAGER.id, from: null, to: 5 },
      { by: MANAGER.id, from: 5, to: 4 },
      { by: MANAGER.id, from: 4, to: null },
    ]);
  });

  it("is taken with a proposed part", async () => {
    const { r, open } = await heldReceipt({ quantity: 2.5 });
    await lineItemService.proposeProvisionalItem(r.id, open.id, {
      proposedName: "Felt", proposedCategoryId: 1, proposedSubcategoryId: 2, proposedUsageBehavior: "Durable", conversionFactor: 3, stockCount: 7,
    });
    expect(await line(open.id)).toMatchObject({ recognitionStatus: "provisional", stockCount: 7 });
  });

  it.each([
    ["the item", { gtin13: OTHER_GTIN, conversionFactor: 3 }],
    ["the factor", { gtin13: GTIN, conversionFactor: 5 }],
  ])("is cleared when %s changes, and the line needs a count again", async (_what, body) => {
    const { r, matched, open } = await heldReceipt({ stockCount: 8 });
    await lineItemService.associateGtin(r.id, matched.id, body);
    expect((await line(matched.id)).stockCount).toBeNull();
    expect(await countEvents()).toEqual([{ by: MANAGER.id, from: 8, to: null }]);

    await lineItemService.markNonInventory(r.id, open.id);
    expect(await state(r.id)).toBe("pending_review");
  });

  it("is cleared by a catalog remap", async () => {
    const r = await makeReceipt({ lineCount: 2, quantity: 2.5 });
    const provisional = await makeLineStatus(r.id, { recognitionStatus: "provisional", provisionalItemGtin13: PROV, proposedName: "Felt", conversionFactor: 3, stockCount: 8 });
    await makeLineStatus(r.id, { receiptLineItemId: 2, recognitionStatus: "unrecognized" });
    await orgEventConsumer.onOrgEvents([{ id: 5, orgId: TEST_ORG_ID, eventType: "provisional_mapped_to_existing", payload: JSON.stringify({ version: 1, provisionalGtin13: PROV, realGtin13: GTIN }) }]);
    expect(await line(provisional.id)).toMatchObject({ recognitionStatus: "recognized", assignedGtin13: GTIN, stockCount: null });
    expect(await countEvents()).toMatchObject([{ from: 8, to: null }]);
    expect(await state(r.id)).toBe("pending_review");
  });

  it.each(["applying", "apply_failed", "resolved"] as const)("is refused once the receipt is %s", async (locked) => {
    const { r, matched } = await heldReceipt();
    await placeIn(r.id, locked);
    await expect(lineItemService.associateGtin(r.id, matched.id, { gtin13: GTIN, conversionFactor: 3, stockCount: 8 })).rejects.toMatchObject({ status: 409 });
    expect((await line(matched.id)).stockCount).toBeNull();
  });

  it.each([0, -1, 7.5])("is refused when it is %d", (stockCount) => {
    expect(AssociateBodySchema.safeParse({ gtin13: GTIN, stockCount }).success).toBe(false);
  });
});

describeDb("a receipt already in Apply failed", () => {
  it("loads on retry when its part-unit line converts to a whole number", async () => {
    const r = await makeReceipt({ state: "apply_failed", quantity: 2.5 });
    await makeLineStatus(r.id, { assignedGtin13: GTIN, conversionFactor: 36 });
    await receiptService.retryApply(r.id);
    expect(await receiptService.apply(r.id)).toEqual({ state: "resolved" });
    expect(sinks.calls.inventory[0].lineItems[0]).toMatchObject({ quantityDelta: 2.5, conversionFactor: 36 });
  });
});
