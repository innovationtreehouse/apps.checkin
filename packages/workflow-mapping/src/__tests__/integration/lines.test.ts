/** Line decisions: associate, propose, non-inventory, the 409 rule, auto-proceed, actor attribution. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CatalogItemReferenceProposal, CatalogProvisionalItemProposal, CatalogReferenceConflict } from "@checkin/receipt-types";
import { db } from "../../db";
import type { CatalogReader, CatalogSubmissions, RefCheckResult } from "../../contract";
import { lineItemService } from "../../services/lineItemService";
import { orgEventConsumer } from "../../services/orgEventConsumer";
import { receiptService } from "../../services/receiptService";
import { describeDb, unsealed } from "../helpers/db";
import { MANAGER, OTHER_ORG_ID, TEST_ORG_ID, buildReceiptPayload, clearAll, configure, makeLineStatus, makeReceipt, recordingSinks } from "../helpers/setup";

const noRef = { exists: false, gtin13: null, id: null, conversionFactor: 1, conversionVersion: 1 };
// The catalog's approved, non-archived items; an archived or unknown GTIN reads as null.
const ACTIVE_GTINS = new Set(["0000000000017", "0000000000024"]);
let refCheck: RefCheckResult;
let submitted: {
  proposals: CatalogItemReferenceProposal[];
  conflicts: CatalogReferenceConflict[];
  provisionals: CatalogProvisionalItemProposal[];
};
let sinks: ReturnType<typeof recordingSinks>;

function catalog(): { catalogReader: CatalogReader; catalogSubmissions: CatalogSubmissions } {
  return {
    catalogReader: {
      lookupItems: async () => [],
      checkReferences: async () => refCheck,
      getOrgProvisionalItem: async () => null,
      searchOrgProvisionalItems: async () => [],
      getActiveItem: async (gtin13) => (ACTIVE_GTINS.has(gtin13) ? { gtin13, name: "Hex bolt" } : null),
    },
    catalogSubmissions: {
      proposeItemReference: async (p) => (submitted.proposals.push(p), { id: 1 }),
      reportConflict: async (p) => (submitted.conflicts.push(p), { id: 2 }),
      allocateProvisionalGtin: async () => "2000000000015",
      proposeProvisionalItem: async (p) => void submitted.provisionals.push(p),
    },
  };
}

beforeEach(async () => {
  await clearAll();
  refCheck = { mfr_part: noRef, retailer_part: noRef, mfr_desc: noRef, wouldCreateNewReference: true };
  submitted = { proposals: [], conflicts: [], provisionals: [] };
  sinks = recordingSinks();
  configure({ ...catalog(), ...sinks });
});

async function pendingWithLines(n = 1) {
  const r = await makeReceipt({ state: "pending_review", lineCount: n });
  const lines = [];
  for (let i = 1; i <= n; i++) lines.push(await makeLineStatus(r.id, { receiptLineItemId: i, recognitionStatus: "unrecognized" }));
  return { r, lines };
}

describeDb("associate (CI3, optimistic)", () => {
  it("recognizes the line at once and proposes a new reference stamped with the principal's id", async () => {
    const { r, lines } = await pendingWithLines(2);
    await lineItemService.associateGtin(r.id, lines[0].id, { gtin13: "0000000000017", conversionFactor: 4 });
    const ls = await db.receivedReceiptLineStatus.findUniqueOrThrow({ where: { id: lines[0].id } });
    expect(ls).toMatchObject({ recognitionStatus: "recognized", assignedGtin13: "0000000000017", conversionFactor: 4 });
    expect(submitted.proposals).toHaveLength(1);
    // The payload's submitterId (4242) is data, never the actor.
    expect(submitted.proposals[0].localUserId).toBe(MANAGER.id);
    const audit = await db.workflowAuditLog.findFirstOrThrow({ where: { eventType: "line_associated" } });
    expect(audit).toMatchObject({ actorUserId: MANAGER.id, actorUsername: MANAGER.name });
  });

  it("leaves a line already associated with the same GTIN and factor as it is: no write, event or proposal", async () => {
    const { r, lines } = await pendingWithLines(2);
    await db.receivedReceiptLineStatus.update({
      where: { id: lines[0].id },
      data: { recognitionStatus: "recognized", assignedGtin13: "0000000000017", conversionFactor: 4, conversionVersion: 3 },
    });
    const before = await db.receivedReceiptLineStatus.findUniqueOrThrow({ where: { id: lines[0].id } });
    await lineItemService.associateGtin(r.id, lines[0].id, { gtin13: "0000000000017", conversionFactor: 4 });
    expect(await db.receivedReceiptLineStatus.findUniqueOrThrow({ where: { id: lines[0].id } })).toEqual(before);
    expect(await db.workflowAuditLog.count({ where: { eventType: "line_associated" } })).toBe(0);
    expect(submitted.proposals).toHaveLength(0);
  });

  it.each([
    ["submitted the receipt", { id: 4242, name: "submitter" }],
    ["is paid back for it", { id: 8, name: "Jane Doe" }],
  ])("lets the inventory manager who %s map its lines", async (_who, principal) => {
    configure({ ...catalog(), ...sinks, principal });
    const { r, lines } = await pendingWithLines(2);
    expect(JSON.parse(r.receiptJson)).toMatchObject({ submitterId: 4242, needsReimbursement: true, reimbursementFor: "Jane Doe" });

    await lineItemService.associateGtin(r.id, lines[0].id, { gtin13: "0000000000017" });

    expect(await db.receivedReceiptLineStatus.findUniqueOrThrow({ where: { id: lines[0].id } })).toMatchObject({ recognitionStatus: "recognized", assignedGtin13: "0000000000017" });
    expect(await db.workflowAuditLog.findFirstOrThrow({ where: { eventType: "line_associated" } })).toMatchObject({ actorUserId: principal.id });
  });

  it("writes one association when two identical associates race", async () => {
    const { r, lines } = await pendingWithLines(2);
    const body = { gtin13: "0000000000017", conversionFactor: 4 };
    await Promise.all([
      lineItemService.associateGtin(r.id, lines[0].id, body),
      lineItemService.associateGtin(r.id, lines[0].id, body),
    ]);
    expect(await db.workflowAuditLog.count({ where: { eventType: "line_associated" } })).toBe(1);
  });

  it("rewrites the line when the factor changes, resetting the conversion version", async () => {
    const { r, lines } = await pendingWithLines(2);
    await db.receivedReceiptLineStatus.update({
      where: { id: lines[0].id },
      data: { recognitionStatus: "recognized", assignedGtin13: "0000000000017", conversionFactor: 4, conversionVersion: 3 },
    });
    await lineItemService.associateGtin(r.id, lines[0].id, { gtin13: "0000000000017", conversionFactor: 6 });
    expect(await db.receivedReceiptLineStatus.findUniqueOrThrow({ where: { id: lines[0].id } })).toMatchObject({ conversionFactor: 6, conversionVersion: 1 });
    expect(await db.workflowAuditLog.count({ where: { eventType: "line_associated" } })).toBe(1);
  });

  it("reports a conflict when an existing reference has a different GTIN", async () => {
    refCheck.mfr_part = { exists: true, gtin13: "0000000000024", id: 9, conversionFactor: 1, conversionVersion: 1 };
    const { r, lines } = await pendingWithLines(2);
    await lineItemService.associateGtin(r.id, lines[0].id, { gtin13: "0000000000017" });
    expect(submitted.conflicts).toEqual([
      expect.objectContaining({ itemReferenceId: 9, existingGtin13: "0000000000024", proposedGtin13: "0000000000017", manufacturer: "Acme", partNumber: "PN-1" }),
    ]);
  });

  describe("a line with a manufacturer and description but no part number", () => {
    async function describedLine() {
      const { r, lines } = await pendingWithLines();
      const payload = buildReceiptPayload({ receiptId: r.receiptId });
      payload.lineItems = payload.lineItems.map((li) => ({ ...li, partNumber: null, description: "  Hex   BOLT\t1/4 in " }));
      await unsealed().receivedReceipt.update({ where: { id: r.id }, data: { receiptJson: JSON.stringify(payload) } });
      return { r, line: lines[0] };
    }

    it("proposes the description in one spelling, whatever its case and spacing", async () => {
      const { r, line } = await describedLine();
      await lineItemService.associateGtin(r.id, line.id, { gtin13: "0000000000017" });
      expect(submitted.proposals).toEqual([expect.objectContaining({ manufacturer: "Acme", description: "hex bolt 1/4 in", gtin13: "0000000000017" })]);
      expect(submitted.proposals[0].partNumber).toBeUndefined();
    });

    it("reports a conflict, and proposes nothing, when the catalog has that description on another item", async () => {
      refCheck.mfr_desc = { exists: true, gtin13: "0000000000024", id: 11, conversionFactor: 1, conversionVersion: 1 };
      const { r, line } = await describedLine();
      await lineItemService.associateGtin(r.id, line.id, { gtin13: "0000000000017" });
      expect(submitted.proposals).toHaveLength(0);
      expect(submitted.conflicts).toEqual([
        expect.objectContaining({ itemReferenceId: 11, existingGtin13: "0000000000024", proposedGtin13: "0000000000017", manufacturer: "Acme", description: "hex bolt 1/4 in" }),
      ]);
    });
  });

  it("503 \"No catalog is connected\" and the line unchanged when the catalog is not wired", async () => {
    configure(sinks);
    const { r, lines } = await pendingWithLines();
    await expect(lineItemService.associateGtin(r.id, lines[0].id, { gtin13: "0000000000017" })).rejects.toMatchObject({ status: 503, message: "No catalog is connected" });
    expect((await db.receivedReceiptLineStatus.findUniqueOrThrow({ where: { id: lines[0].id } })).recognitionStatus).toBe("unrecognized");
  });

  it.each([
    ["malformed", "12345", 400, /not a GTIN-13/],
    ["wrong check digit", "0000000000018", 400, /not a GTIN-13/],
    ["unknown or archived", "0000000000031", 404, /No catalog item has Part ID 0000000000031/],
  ])("%s GTIN: %i, nothing sent to the catalog, and the line unchanged", async (_case, gtin13, status, message) => {
    const { r, lines } = await pendingWithLines();
    await expect(lineItemService.associateGtin(r.id, lines[0].id, { gtin13 })).rejects.toMatchObject({ status, message: expect.stringMatching(message) });
    expect((await db.receivedReceiptLineStatus.findUniqueOrThrow({ where: { id: lines[0].id } })).recognitionStatus).toBe("unrecognized");
    expect(submitted.proposals).toHaveLength(0);
    expect(await db.workflowAuditLog.count({ where: { eventType: "line_associated" } })).toBe(0);
  });

  it("404 for another org's receipt and for a line of another receipt", async () => {
    const foreign = await makeReceipt({ orgId: OTHER_ORG_ID });
    const fl = await makeLineStatus(foreign.id, { recognitionStatus: "unrecognized" });
    await expect(lineItemService.markNonInventory(foreign.id, fl.id)).rejects.toMatchObject({ status: 404 });
    const { r } = await pendingWithLines();
    await expect(lineItemService.markNonInventory(r.id, fl.id)).rejects.toMatchObject({ status: 404 });
  });
});

describeDb("associate to a local-only part", () => {
  it("writes the line and sends no new proposal to the catalog", async () => {
    const LOCAL_ONLY = "0200002701237";
    const { catalogReader, catalogSubmissions } = catalog();
    configure({
      ...sinks,
      catalogSubmissions,
      catalogReader: { ...catalogReader, getOrgProvisionalItem: async () => ({ status: "rejected", proposedName: "Shop-made jig", resolvedToGtin13: null }) },
    });
    const { r, lines } = await pendingWithLines(2);
    await lineItemService.associateGtin(r.id, lines[0].id, { gtin13: LOCAL_ONLY, conversionFactor: 2 });
    expect(await db.receivedReceiptLineStatus.findUniqueOrThrow({ where: { id: lines[0].id } })).toMatchObject({
      recognitionStatus: "provisional",
      provisionalItemGtin13: LOCAL_ONLY,
      assignedGtin13: null,
      proposedName: "Shop-made jig",
      conversionFactor: 2,
    });
    expect(submitted).toEqual({ proposals: [], conflicts: [], provisionals: [] });
    expect(await db.workflowAuditLog.count({ where: { eventType: "line_associated" } })).toBe(1);
    expect(await db.workflowAuditLog.count({ where: { eventType: "line_proposed" } })).toBe(0);
  });
});

describeDb("propose", () => {
  it("allocates a provisional GTIN, proposes it, and marks the line provisional", async () => {
    const { r, lines } = await pendingWithLines(2);
    const res = await lineItemService.proposeProvisionalItem(r.id, lines[0].id, {
      proposedName: "Widget",
      proposedCategoryId: 1,
      proposedSubcategoryId: 2,
      proposedUsageBehavior: "Durable",
      conversionFactor: 5,
    });
    expect(res).toEqual({ provisionalGtin13: "2000000000015" });
    expect(submitted.provisionals[0]).toMatchObject({ provisionalGtin13: "2000000000015", localUserId: MANAGER.id, conversionFactor: 5 });
    expect(await db.receivedReceiptLineStatus.findUniqueOrThrow({ where: { id: lines[0].id } })).toMatchObject({
      recognitionStatus: "provisional",
      provisionalItemGtin13: "2000000000015",
      proposedName: "Widget",
    });
  });
});

describeDb("non-inventory and auto-proceed", () => {
  it("resolving the last line proceeds and pushes", async () => {
    const { r, lines } = await pendingWithLines(2);
    await lineItemService.markNonInventory(r.id, lines[0].id);
    expect((await db.receivedReceipt.findUniqueOrThrow({ where: { id: r.id } })).state).toBe("pending_review");
    await lineItemService.associateGtin(r.id, lines[1].id, { gtin13: "0000000000017" });
    expect((await db.receivedReceipt.findUniqueOrThrow({ where: { id: r.id } })).state).toBe("resolved");
    expect(sinks.calls.inventory[0].lineItems).toHaveLength(1);
  });
});

describeDb("line edits are refused once a receipt is sent to apply", () => {
  for (const state of ["applying", "apply_failed", "resolved"] as const) {
    it(`409 on ${state} for every line decision`, async () => {
      const r = await makeReceipt({ state });
      const ls = await makeLineStatus(r.id, { recognitionStatus: "recognized", assignedGtin13: "0000000000017" });
      await expect(lineItemService.markNonInventory(r.id, ls.id)).rejects.toMatchObject({ status: 409 });
      await expect(lineItemService.associateGtin(r.id, ls.id, { gtin13: "0000000000024" })).rejects.toMatchObject({ status: 409 });
      await expect(
        lineItemService.proposeProvisionalItem(r.id, ls.id, { proposedName: "x", proposedCategoryId: 1, proposedSubcategoryId: 1, proposedUsageBehavior: "Durable" }),
      ).rejects.toMatchObject({ status: 409 });
      expect(await db.receivedReceiptLineStatus.findUniqueOrThrow({ where: { id: ls.id } })).toMatchObject({
        recognitionStatus: "recognized",
        assignedGtin13: "0000000000017",
      });
      expect(submitted.proposals).toHaveLength(0);
    });
  }
});

describeDb("an id-less session is unauthenticated", () => {
  it("401 on every write and read, nothing written", async () => {
    const { r, lines } = await pendingWithLines();
    configure({ ...catalog(), ...sinks, principal: { id: Number.NaN, name: "ghost" } });
    const calls = [
      () => lineItemService.associateGtin(r.id, lines[0].id, { gtin13: "0000000000017" }),
      () => lineItemService.markNonInventory(r.id, lines[0].id),
      () => lineItemService.proposeProvisionalItem(r.id, lines[0].id, { proposedName: "x", proposedCategoryId: 1, proposedSubcategoryId: 1, proposedUsageBehavior: "Durable" }),
      () => receiptService.proceed(r.id),
      () => receiptService.apply(r.id),
      () => receiptService.retryApply(r.id),
      () => receiptService.list(),
      () => receiptService.counts(),
      () => receiptService.detail(r.id),
      () => receiptService.auditLog(),
    ];
    for (const call of calls) await expect(call()).rejects.toMatchObject({ status: 401 });
    expect(await db.workflowAuditLog.count()).toBe(0);
  });
});

describeDb("a changed decision leaves only its own GTIN on the line", () => {
  it("re-proposing or marking not-inventory clears the linked GTIN", async () => {
    const { r, lines } = await pendingWithLines(3);
    const [proposed, nonInventory] = lines;
    for (const ls of [proposed, nonInventory]) {
      await lineItemService.associateGtin(r.id, ls.id, { gtin13: "0000000000017" });
    }
    await lineItemService.proposeProvisionalItem(r.id, proposed.id, {
      proposedName: "Widget",
      proposedCategoryId: 1,
      proposedSubcategoryId: 2,
      proposedUsageBehavior: "Durable",
    });
    await lineItemService.markNonInventory(r.id, nonInventory.id);
    const read = (id: number) => db.receivedReceiptLineStatus.findUniqueOrThrow({ where: { id } });
    expect(await read(proposed.id)).toMatchObject({
      recognitionStatus: "provisional",
      assignedGtin13: null,
      provisionalItemGtin13: "2000000000015",
    });
    expect(await read(nonInventory.id)).toMatchObject({
      recognitionStatus: "non_inventory",
      assignedGtin13: null,
      provisionalItemGtin13: null,
    });
  });
});

describeDb("a catalog remap after the manager's decision", () => {
  const PROV = "2000000000015";
  const REAL = "0000000000031";
  const approved = {
    id: 9,
    orgId: TEST_ORG_ID,
    eventType: "provisional_approved",
    payload: JSON.stringify({ version: 1, provisionalGtin13: PROV, realGtin13: REAL, name: "Widget", conversionFactor: 6, conversionVersion: 2 }),
  };

  // Two lines, so the open second line keeps the receipt editable.
  async function proposedLine() {
    const { r, lines } = await pendingWithLines(2);
    await lineItemService.proposeProvisionalItem(r.id, lines[0].id, {
      proposedName: "Widget",
      proposedCategoryId: 1,
      proposedSubcategoryId: 2,
      proposedUsageBehavior: "Durable",
    });
    return { r, ls: lines[0] };
  }
  const read = (id: number) => db.receivedReceiptLineStatus.findUniqueOrThrow({ where: { id } });

  it("keeps the manager's link", async () => {
    const { r, ls } = await proposedLine();
    await lineItemService.associateGtin(r.id, ls.id, { gtin13: "0000000000017" });
    await orgEventConsumer.onOrgEvents([approved]);
    expect(await read(ls.id)).toMatchObject({ recognitionStatus: "recognized", assignedGtin13: "0000000000017", provisionalItemGtin13: null, proposedName: null });
    expect(await db.workflowAuditLog.count({ where: { eventType: "line_remapped" } })).toBe(0);
  });

  it("keeps the manager's not-inventory decision", async () => {
    const { r, ls } = await proposedLine();
    await lineItemService.markNonInventory(r.id, ls.id);
    await orgEventConsumer.onOrgEvents([approved]);
    expect(await read(ls.id)).toMatchObject({ recognitionStatus: "non_inventory", assignedGtin13: null, provisionalItemGtin13: null, proposedName: null });
    expect(await db.workflowAuditLog.count({ where: { eventType: "line_remapped" } })).toBe(0);
  });

  it("remaps a line that is still provisional, and a replay changes nothing", async () => {
    const { ls } = await proposedLine();
    await orgEventConsumer.onOrgEvents([approved]);
    const remapped = await read(ls.id);
    expect(remapped).toMatchObject({ recognitionStatus: "recognized", assignedGtin13: REAL, conversionFactor: 6, conversionVersion: 2 });
    await orgEventConsumer.onOrgEvents([approved]);
    expect(await read(ls.id)).toEqual(remapped);
    expect(await db.workflowAuditLog.count({ where: { eventType: "line_remapped" } })).toBe(1);
  });

  it("leaves a line re-proposed between the remap's read and write on its new provisional", async () => {
    const { ls } = await proposedLine();
    const P2 = "2000000000022";
    const lines = db.receivedReceiptLineStatus;
    const findMany = lines.findMany.bind(lines);
    // The manager's re-propose commits after the remap reads its lines.
    const readThenRepropose = async (args: Parameters<typeof findMany>[0]) => {
      const found = await findMany(args);
      await lines.update({ where: { id: ls.id }, data: { provisionalItemGtin13: P2 } });
      return found;
    };
    const spy = vi.spyOn(lines, "findMany").mockImplementationOnce((args) => {
      const read = readThenRepropose(args);
      return { then: read.then.bind(read), catch: read.catch.bind(read), finally: read.finally.bind(read), [Symbol.toStringTag]: "PrismaPromise" as const };
    });
    await orgEventConsumer.onOrgEvents([approved]);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
    expect(await db.workflowFailedOrgEvent.count()).toBe(0);
    expect(await read(ls.id)).toMatchObject({ recognitionStatus: "provisional", provisionalItemGtin13: P2, assignedGtin13: null });
    expect(await db.workflowAuditLog.count({ where: { eventType: "line_remapped" } })).toBe(0);
  });
});
