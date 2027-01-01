/** The status row a disbursement keeps from upload to completion, moved by its machine, against Postgres. */
import { apply } from "@checkin/lifecycle";
import { beforeEach, expect, it } from "vitest";
import { db, getPrisma } from "../../db";
import { disbursementService } from "../../services/disbursementService";
import { sendDisbursementEvent } from "../../workflows/disbursement.actor";
import { DISBURSEMENT_STATES, disbursementMachine } from "../../workflows/disbursement.machine";
import { describeDb } from "../helpers/db";
import { TEST_ORG_ID, configureTestRuntime, makeAccountMapRule, makeFile, makeTransaction } from "../helpers/factories";

const orgId = TEST_ORG_ID;
const disbursementId = "status-1";
const AUDIT = { actorUserId: 7, actorUsername: "finance", correlationId: "corr-1" };
const rows = () => db.disbursementSnapshot.findMany({ where: { orgId, disbursementId } });
let fileId: number;

beforeEach(async () => {
  await db.workflowEvent.deleteMany({});
  await db.disbursementEvent.deleteMany({});
  await db.disbursementHold.deleteMany({});
  await getPrisma().disbursementSnapshot.deleteMany({});
  await db.transaction.deleteMany({});
  await db.uploadedFile.deleteMany({});
  await db.accountMap.deleteMany({});
  fileId = (await makeFile(orgId)).id;
  configureTestRuntime();
});

describeDb("a disbursement's status row", () => {
  it("is one row from its first cycle to completion, with the same audit rows in the same order", async () => {
    const gift = await makeTransaction(orgId, fileId, { disbursementId, companyName: "Unknown Corp" });
    const send = (event: Parameters<typeof sendDisbursementEvent>[2]) => sendDisbursementEvent(orgId, disbursementId, event, AUDIT);

    await send({ type: "OWNER_ASSIGNED", allReady: false });
    expect(await rows()).toMatchObject([{ state: "awaiting_ownership", version: 0, context: JSON.stringify({ orgId, disbursementId }) }]);
    expect(await db.workflowEvent.count()).toBe(0);

    await send({ type: "OWNER_ASSIGNED", allReady: true });
    expect(await rows()).toMatchObject([{ state: "on_hold", version: 0 }]);
    await send({ type: "HOLD_RESUBMITTED" });
    expect(await rows()).toMatchObject([{ state: "on_hold", version: 1 }]);
    await makeAccountMapRule(orgId, { companyName: "Unknown Corp" });
    await send({ type: "HOLD_RESUBMITTED" });
    expect(await rows()).toMatchObject([{ state: "completed" }]);

    const events = await db.workflowEvent.findMany({ where: { orgId, disbursementId }, orderBy: { id: "asc" } });
    const payload = JSON.parse((await db.disbursementEvent.findFirstOrThrow({ where: { orgId, disbursementId } })).payload);
    const onGift = { entityType: "transaction", entityId: String(gift.id) };
    const onPayout = { entityType: "disbursement", entityId: disbursementId };
    const expected = [
      { ...onGift, eventType: "HOLD_CREATED", payload: { reason: "NO_MATCH" } },
      { ...onPayout, eventType: "STATE_TRANSITION", payload: { from: "awaiting_ownership", to: "on_hold", triggeredBy: "OWNER_ASSIGNED" } },
      { ...onGift, eventType: "HOLD_RESOLVED", payload: null },
      { ...onGift, eventType: "HOLD_CREATED", payload: { reason: "NO_MATCH" } },
      { ...onPayout, eventType: "STATE_TRANSITION", payload: { from: "on_hold", to: "on_hold", triggeredBy: "HOLD_RESUBMITTED" } },
      { ...onGift, eventType: "HOLD_RESOLVED", payload: null },
      { ...onPayout, eventType: "STATE_TRANSITION", payload: { from: "on_hold", to: "completed", triggeredBy: "HOLD_RESUBMITTED" } },
      { ...onPayout, eventType: "DISBURSEMENT_COMPLETED", payload },
    ];
    expect(events.map(({ entityType, entityId, eventType, payload: p }) => ({ entityType, entityId, eventType, payload: p === null ? null : JSON.parse(p) }))).toEqual(expected);
    for (const e of events) expect(e).toMatchObject(AUDIT);
  });

  it("refuses a resubmit of a completed disbursement, naming its state", async () => {
    await makeTransaction(orgId, fileId, { disbursementId });
    await makeAccountMapRule(orgId);
    await sendDisbursementEvent(orgId, disbursementId, { type: "OWNER_ASSIGNED", allReady: true });
    await expect(disbursementService.resubmitHold(orgId, disbursementId, AUDIT)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("'completed'") });
    expect(await db.disbursementEvent.count({ where: { orgId, disbursementId } })).toBe(1);
  });

  it("is moved only in its own organisation, and never out of completed", async () => {
    await getPrisma().disbursementSnapshot.create({ data: { orgId, disbursementId, state: "completed", context: "{}" } });
    await getPrisma().disbursementSnapshot.create({ data: { orgId: "other-org", disbursementId, state: "on_hold", context: "{}" } });
    expect(await apply(db, disbursementMachine, { orgId, disbursementId }, "hold", { record: "none" })).toEqual({ applied: false, at: "completed" });
    expect(await apply(db, disbursementMachine, { orgId: "other-org", disbursementId }, "complete", { record: "none" })).toMatchObject({ applied: true, moved: true });
    expect(await rows()).toMatchObject([{ state: "completed" }]);
  });

  it("has an enum of exactly the machine's states", async () => {
    const [{ states }] = await db.$queryRaw<{ states: string[] }[]>`SELECT enum_range(NULL::"DisbursementState")::text[] AS states`;
    expect(states).toEqual([...DISBURSEMENT_STATES]);
  });
});
