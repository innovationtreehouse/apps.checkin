/** The received-receipt machine on the lifecycle engine, against Postgres: its scope, its audit row, its column's enum, and the retry that moves nothing. */
import { apply } from "@checkin/lifecycle";
import { beforeEach, expect, it } from "vitest";
import { db } from "../../db";
import { receiptService } from "../../services/receiptService";
import { receivedReceiptMachine, type MoveAudit } from "../../workflows/received-receipt.machine";
import { describeDb } from "../helpers/db";
import { MANAGER, OTHER_ORG_ID, TEST_ORG_ID, clearAll, configure, makeReceipt, recordingSinks } from "../helpers/setup";

const ACTOR = { actorUserId: 3, actorUsername: "manager" };
const row = (id: number) => db.receivedReceipt.findUniqueOrThrow({ where: { id } });
const audits = (id: number) => db.workflowAuditLog.findMany({ where: { receivedReceiptId: id } });

beforeEach(async () => {
  await clearAll();
  configure(recordingSinks());
});

describeDb("received-receipt machine on the engine", () => {
  it("moves a receipt and audits it with the states it left and entered", async () => {
    const { id } = await makeReceipt({ state: "apply_failed" });
    const moved = await apply(db, receivedReceiptMachine, { id, orgId: TEST_ORG_ID }, "retry", {
      actor: ACTOR,
      record: (): MoveAudit => ({ orgId: TEST_ORG_ID, eventType: "receipt_retry_started" }),
    });
    expect(moved).toEqual({ applied: true, moved: true, from: "apply_failed", to: "applying" });
    expect((await row(id)).state).toBe("applying");
    expect(await audits(id)).toMatchObject([{ ...ACTOR, orgId: TEST_ORG_ID, eventType: "receipt_retry_started", fromState: "apply_failed", toState: "applying", details: null }]);
  });

  it("refuses a receipt of another organisation", async () => {
    const { id } = await makeReceipt({ state: "apply_failed", orgId: OTHER_ORG_ID });
    expect(await apply(db, receivedReceiptMachine, { id, orgId: TEST_ORG_ID }, "retry", { actor: ACTOR, record: "none" })).toEqual({ applied: false, at: null });
    expect((await row(id)).state).toBe("apply_failed");
  });

  it("refuses a move the machine has no edge for", async () => {
    const { id } = await makeReceipt({ state: "resolved" });
    expect(await apply(db, receivedReceiptMachine, { id, orgId: TEST_ORG_ID }, "retry", { actor: ACTOR, record: "none" })).toEqual({ applied: false, at: "resolved" });
  });
});

describeDb("the state column's enum", () => {
  it("holds exactly the machine's states", async () => {
    const [{ states }] = await db.$queryRaw<{ states: string[] }[]>`SELECT enum_range(NULL::"ReceivedReceiptState")::text[] AS states`;
    expect(states).toEqual([...receivedReceiptMachine.states]);
  });
});

describeDb("retrying a receipt left applying", () => {
  it("keeps it applying, marks it written now and audits the retry", async () => {
    const { id } = await makeReceipt({ state: "applying" });
    const longAgo = new Date(Date.now() - 60_000);
    await db.receivedReceipt.update({ where: { id }, data: { updatedAt: longAgo } });

    expect(await receiptService.retryApply(id)).toEqual({ state: "applying" });

    const after = await row(id);
    expect(after.state).toBe("applying");
    expect(after.updatedAt.getTime()).toBeGreaterThan(longAgo.getTime());
    expect(await audits(id)).toMatchObject([{ actorUserId: MANAGER.id, eventType: "receipt_retry_started", fromState: "applying", toState: "applying" }]);
  });

  it("of two at once, one wins and the other gets 409", async () => {
    const { id } = await makeReceipt({ state: "applying" });
    await db.receivedReceipt.update({ where: { id }, data: { updatedAt: new Date(Date.now() - 60_000) } });

    const results = await Promise.allSettled([receiptService.retryApply(id), receiptService.retryApply(id)]);

    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(results.find((r) => r.status === "rejected")).toMatchObject({ reason: { status: 409 } });
    expect(await audits(id)).toHaveLength(1);
  });
});
