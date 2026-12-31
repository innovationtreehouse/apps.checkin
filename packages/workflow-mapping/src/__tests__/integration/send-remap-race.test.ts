/** A send overlapping a catalog remap of one of its lines: whichever takes the line's lock first wins, on both send paths. */
import { backendPid, waitersBehind } from "@checkin/pg-test-harness";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../../db";
import { tryAutoProceedApply } from "../../lib/auto-proceed";
import { orgEventConsumer } from "../../services/orgEventConsumer";
import { lockLine } from "../../services/receiptLookup";
import { receiptService } from "../../services/receiptService";
import { describeDb } from "../helpers/db";
import { MANAGER, TEST_ORG_ID, clearAll, configure, makeLineStatus, makeReceipt, recordingSinks } from "../helpers/setup";

const PROV = "2000000000015";
const REAL = "0000000000017";

let sinks: ReturnType<typeof recordingSinks>;

beforeEach(async () => {
  await clearAll();
  sinks = recordingSinks();
  configure(sinks);
});

type Receipt = Awaited<ReturnType<typeof makeReceipt>>;

/** A receipt whose lines are settled only while line 2, a proposed part at a part-unit quantity, keeps its count. */
async function countedReceipt() {
  const r = await makeReceipt({ lineCount: 2, quantity: 2.5 });
  await makeLineStatus(r.id, { recognitionStatus: "non_inventory" });
  const line = await makeLineStatus(r.id, {
    receiptLineItemId: 2, recognitionStatus: "provisional", provisionalItemGtin13: PROV, proposedName: "Felt", conversionFactor: 3, stockCount: 8,
  });
  return { r, line };
}

const remap = () =>
  orgEventConsumer.onOrgEvents([
    { id: 5, orgId: TEST_ORG_ID, eventType: "provisional_mapped_to_existing", payload: JSON.stringify({ version: 1, provisionalGtin13: PROV, realGtin13: REAL }) },
  ]);

/** Runs `first` then `second` while the line is locked, each queued on the lock before the next step, then lets them go in that order. */
async function queuedOnLine(lineId: number, first: () => Promise<unknown>, second: () => Promise<unknown>) {
  const running: Promise<unknown>[] = [];
  await db.$transaction(async (tx) => {
    await lockLine(tx, lineId);
    const holder = await backendPid(tx);
    for (const [i, start] of [first, second].entries()) {
      running.push(start());
      await waitersBehind(db, holder, i + 1);
    }
  }, { timeout: 15_000 }).catch(async (err: unknown) => {
    await Promise.allSettled(running);
    throw err;
  });
  return Promise.allSettled(running);
}

const stored = async (id: number) => ({
  state: (await db.receivedReceipt.findUniqueOrThrow({ where: { id } })).state,
  events: (await db.workflowAuditLog.findMany({ where: { receivedReceiptId: id }, orderBy: { id: "asc" } })).map((e) => e.eventType),
});
const lineRow = (id: number) => db.receivedReceiptLineStatus.findUniqueOrThrow({ where: { id } });

describeDb("a send and a remap of one of its lines", () => {
  describe.each([
    {
      path: "automatic",
      send: (r: Receipt): Promise<unknown> => tryAutoProceedApply(r.id, r, MANAGER),
      refused: { status: "fulfilled" },
      sentEvent: "auto_proceed_triggered",
      sentState: "resolved",
      pushes: 1,
    },
    {
      path: "manual",
      send: (r: Receipt): Promise<unknown> => receiptService.proceed(r.id),
      refused: { status: "rejected", reason: { status: 400, message: "1 line item(s) still need a stock count" } },
      sentEvent: "receipt_proceeded",
      sentState: "applying",
      pushes: 0,
    },
  ])("$path send overlapping a remap", ({ send, refused, sentEvent, sentState, pushes }) => {
    it("a remap that commits first leaves the receipt in review and unsent", async () => {
      const { r, line } = await countedReceipt();

      const [remapped, sent] = await queuedOnLine(line.id, remap, () => send(r));

      expect(remapped).toMatchObject({ status: "fulfilled" });
      expect(sent).toMatchObject(refused);
      expect(await lineRow(line.id)).toMatchObject({ recognitionStatus: "recognized", assignedGtin13: REAL, stockCount: null });
      expect(await stored(r.id)).toEqual({ state: "pending_review", events: ["line_remapped", "line_count_set"] });
      expect(sinks.calls.inventory).toHaveLength(0);
      expect(sinks.calls.expense).toHaveLength(0);
    });

    it("a remap that arrives during the send waits, then changes nothing", async () => {
      const { r, line } = await countedReceipt();

      const [sent, remapped] = await queuedOnLine(line.id, () => send(r), remap);

      expect([sent.status, remapped.status]).toEqual(["fulfilled", "fulfilled"]);
      expect(await lineRow(line.id)).toEqual(line);
      const { state, events } = await stored(r.id);
      expect(state).toBe(sentState);
      expect(events).toContain(sentEvent);
      expect(events).not.toContain("line_remapped");
      expect(sinks.calls.inventory).toHaveLength(pushes);
    });
  });
});
