/** The route factories: id parsing, org scope, the acting principal, and the bag each one answers with. */
import { beforeEach, expect, it } from "vitest";
import { db } from "../../db";
import * as routes from "../../routes";
import { describeDb } from "../helpers/db";
import { MANAGER, OTHER_ORG_ID, clearAll, configure, makeLineStatus, makeReceipt, recordingSinks } from "../helpers/setup";

let sinks: ReturnType<typeof recordingSinks>;

const get = (query = "") => new Request(`http://test/api/workflow-mapping${query}`);
const post = (body: unknown = {}) =>
  new Request("http://test/api/workflow-mapping", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const at = (id: number, lineStatusId?: number) => ({ id: String(id), ...(lineStatusId === undefined ? {} : { lineStatusId: String(lineStatusId) }) });

beforeEach(async () => {
  await clearAll();
  sinks = recordingSinks();
  configure(sinks);
});

describeDb("reads", () => {
  it("lists by the state filter and counts, both within the org", async () => {
    const pending = await makeReceipt({ state: "pending_review" });
    const failed = await makeReceipt({ state: "apply_failed" });
    await makeReceipt({ state: "pending_review", orgId: OTHER_ORG_ID });

    const listed = (await routes.listReceipts({ req: get("?state=pending_review,apply_failed"), params: {} })).WorkflowReceiptSummary as { id: number }[];
    expect(listed.map((r) => r.id).sort()).toEqual([pending.id, failed.id].sort());
    expect((await routes.receiptCounts({ req: get(), params: {} })).WorkflowReceiptCount).toMatchObject({ pending_review: 1, apply_failed: 1 });
  });

  it("answers a receipt's detail with its three models, and another org's receipt with 404", async () => {
    const r = await makeReceipt();
    const line = await makeLineStatus(r.id, { recognitionStatus: "unrecognized" });
    const out = await routes.receiptDetail({ req: get(), params: at(r.id) });
    expect(out.ReceivedReceipt).toMatchObject({ id: r.id });
    expect(out.WorkflowReceiptView).toMatchObject({ vendorName: "Acme Hardware" });
    expect((out.ReceivedReceiptLineStatus as { id: number }[]).map((l) => l.id)).toEqual([line.id]);

    const foreign = await makeReceipt({ orgId: OTHER_ORG_ID });
    await expect(routes.receiptDetail({ req: get(), params: at(foreign.id) })).rejects.toMatchObject({ status: 404 });
    await expect(routes.receiptDetail({ req: get(), params: { id: "x" } })).rejects.toMatchObject({ status: 400 });
  });

  it("reads the audit log for one receipt, capped by limit, and refuses a malformed receiptId", async () => {
    const r = await makeReceipt({ state: "pending_review" });
    await makeLineStatus(r.id, { recognitionStatus: "recognized", assignedGtin13: "0000000000017" });
    await routes.proceed({ req: post(), params: at(r.id) });
    const other = await makeReceipt({ state: "pending_review" });
    await makeLineStatus(other.id, { recognitionStatus: "recognized", assignedGtin13: "0000000000017" });
    await routes.proceed({ req: post(), params: at(other.id) });

    const rows = (await routes.auditLog({ req: get(`?receiptId=${r.id}&limit=5`), params: {} })).WorkflowAuditLog as { receivedReceiptId: number }[];
    expect(rows.map((row) => row.receivedReceiptId)).toEqual([r.id]);
    expect((await routes.auditLog({ req: get("?limit=1"), params: {} })).WorkflowAuditLog).toHaveLength(1);
    await expect(routes.auditLog({ req: get("?receiptId=abc"), params: {} })).rejects.toMatchObject({ status: 400 });
  });

  it("refuses the audit log without a principal", async () => {
    configure({ ...sinks, principal: null });
    await expect(routes.auditLog({ req: get(), params: {} })).rejects.toMatchObject({ status: 401 });
  });
});

describeDb("proceed, apply and retry", () => {
  it("proceeds a fully recognized receipt as the principal, then applies it", async () => {
    const r = await makeReceipt({ state: "pending_review" });
    await makeLineStatus(r.id, { recognitionStatus: "recognized", assignedGtin13: "0000000000017" });

    expect((await routes.proceed({ req: post(), params: at(r.id) })).ReceivedReceipt).toEqual({ id: r.id, state: "applying" });
    const event = await db.workflowAuditLog.findFirstOrThrow({ where: { eventType: "receipt_proceeded" } });
    expect(event).toMatchObject({ actorUserId: MANAGER.id, receivedReceiptId: r.id });

    expect((await routes.apply({ req: post(), params: at(r.id) })).ReceivedReceipt).toEqual({ id: r.id, state: "resolved" });
    expect(sinks.calls.expense).toHaveLength(1);
  });

  it("refuses to proceed with an unrecognized line (400) or from a later state (409)", async () => {
    const r = await makeReceipt({ state: "pending_review" });
    await makeLineStatus(r.id, { recognitionStatus: "unrecognized" });
    await expect(routes.proceed({ req: post(), params: at(r.id) })).rejects.toMatchObject({ status: 400 });
    const resolved = await makeReceipt({ state: "resolved" });
    await expect(routes.proceed({ req: post(), params: at(resolved.id) })).rejects.toMatchObject({ status: 409 });
    expect((await db.receivedReceipt.findUniqueOrThrow({ where: { id: r.id } })).state).toBe("pending_review");
  });

  it("answers a failed push with 200, its state and the reason, then retries it", async () => {
    sinks.fail.expense = true;
    const r = await makeReceipt({ state: "applying" });
    await makeLineStatus(r.id, { recognitionStatus: "non_inventory" });

    const out = (await routes.apply({ req: post(), params: at(r.id) })).ReceivedReceipt as { id: number; state: string; validationNotes?: string };
    expect(out).toMatchObject({ id: r.id, state: "apply_failed" });
    expect(out.validationNotes).toEqual(expect.any(String));

    expect((await routes.retryApply({ req: post(), params: at(r.id) })).ReceivedReceipt).toEqual({ id: r.id, state: "applying" });
  });

  it("refuses to apply a receipt still in review, and to retry a resolved one, with 409", async () => {
    const pending = await makeReceipt({ state: "pending_review" });
    await expect(routes.apply({ req: post(), params: at(pending.id) })).rejects.toMatchObject({ status: 409 });
    const resolved = await makeReceipt({ state: "resolved" });
    await expect(routes.retryApply({ req: post(), params: at(resolved.id) })).rejects.toMatchObject({ status: 409 });
    expect(sinks.calls.expense).toHaveLength(0);
  });

  it("answers another org's receipt with 404 on every write", async () => {
    const foreign = await makeReceipt({ state: "applying", orgId: OTHER_ORG_ID });
    await expect(routes.proceed({ req: post(), params: at(foreign.id) })).rejects.toMatchObject({ status: 404 });
    await expect(routes.apply({ req: post(), params: at(foreign.id) })).rejects.toMatchObject({ status: 404 });
    await expect(routes.retryApply({ req: post(), params: at(foreign.id) })).rejects.toMatchObject({ status: 404 });
    expect(sinks.calls.expense).toHaveLength(0);
  });
});

describeDb("line decisions", () => {
  it("marks a line not-inventory, and refuses a line id that is not a number", async () => {
    const r = await makeReceipt({ state: "pending_review", lineCount: 2 });
    const line = await makeLineStatus(r.id, { recognitionStatus: "unrecognized" });
    await makeLineStatus(r.id, { receiptLineItemId: 2, recognitionStatus: "unrecognized" });
    expect(await routes.nonInventory({ req: post(), params: at(r.id, line.id) })).toEqual({});
    expect((await db.receivedReceiptLineStatus.findUniqueOrThrow({ where: { id: line.id } })).recognitionStatus).toBe("non_inventory");
    await expect(routes.nonInventory({ req: post(), params: { id: String(r.id), lineStatusId: "-1" } })).rejects.toMatchObject({ status: 400 });
  });

  it("refuses a line of another receipt with 404, and a line of a receipt past review with 409", async () => {
    const r = await makeReceipt({ state: "pending_review" });
    const other = await makeReceipt({ state: "pending_review" });
    const otherLine = await makeLineStatus(other.id, { recognitionStatus: "unrecognized" });
    await expect(routes.nonInventory({ req: post(), params: at(r.id, otherLine.id) })).rejects.toMatchObject({ status: 404 });

    const applying = await makeReceipt({ state: "applying" });
    const locked = await makeLineStatus(applying.id, { recognitionStatus: "unrecognized" });
    await expect(routes.nonInventory({ req: post(), params: at(applying.id, locked.id) })).rejects.toMatchObject({ status: 409 });
    expect((await db.receivedReceiptLineStatus.findUniqueOrThrow({ where: { id: locked.id } })).recognitionStatus).toBe("unrecognized");
  });

  it("refuses an associate or propose body that fails its schema with 400, before touching the line", async () => {
    const r = await makeReceipt({ state: "pending_review" });
    const line = await makeLineStatus(r.id, { recognitionStatus: "unrecognized" });
    await expect(routes.associate({ req: post({ gtin13: "" }), params: at(r.id, line.id) })).rejects.toMatchObject({ status: 400 });
    await expect(routes.associate({ req: post({ gtin13: "0000000000017", conversionFactor: 0 }), params: at(r.id, line.id) })).rejects.toMatchObject({ status: 400 });
    await expect(
      routes.propose({ req: post({ proposedName: "Bolt", proposedCategoryId: 1, proposedSubcategoryId: 2, proposedUsageBehavior: "bogus" }), params: at(r.id, line.id) }),
    ).rejects.toMatchObject({ status: 400 });
    expect((await db.receivedReceiptLineStatus.findUniqueOrThrow({ where: { id: line.id } })).recognitionStatus).toBe("unrecognized");
  });
});
