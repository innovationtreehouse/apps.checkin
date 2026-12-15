/** The receipt machine on the lifecycle engine, against Postgres: its scope, its two state columns, and the database's copy of its states. */
import type { ReceiptState } from "@checkin/receipt-types";
import { randomUUID } from "node:crypto";
import { apply } from "@checkin/lifecycle";
import { beforeEach, expect, it } from "vitest";
import { db } from "../../db";
import { RECEIPT_STATES, receiptMachine } from "../../workflows/receipt.machine";
import { describeDb, unsealed } from "../helpers/db";
import { ALICE, TEST_ORG_ID, actions, clearAll, configure } from "../helpers/setup";

const OTHER_ORG_ID = "00000000-0000-0000-0000-000000000099";

async function makeReceipt(state: ReceiptState, orgId = TEST_ORG_ID): Promise<string> {
  const id = randomUUID();
  await unsealed().receipt.create({
    data: { id, orgId, uploadedByUserId: ALICE.id, fileHash: randomUUID(), mimeType: "text/plain", details: { create: { orgId, state, stage: state } } },
  });
  return id;
}

const columns = (id: string) => db.receiptDetail.findUniqueOrThrow({ where: { id }, select: { state: true, stage: true } });

beforeEach(async () => {
  await clearAll();
  configure();
});

describeDb("receipt machine on the engine", () => {
  it("moves a receipt in both state columns and audits it as the caller words it", async () => {
    const id = await makeReceipt("duplicate_flagged");
    const moved = await apply(db, receiptMachine, { id, orgId: TEST_ORG_ID }, "clearDuplicate", {
      actor: ALICE,
      record: () => ({ action: "duplicate_cleared" }),
    });
    expect(moved).toEqual({ applied: true, moved: true, from: "duplicate_flagged", to: "uploaded" });
    expect(await columns(id)).toEqual({ state: "uploaded", stage: "uploaded" });
    expect(await actions(id)).toContain("duplicate_cleared");
  });

  it("refuses a receipt of another organisation", async () => {
    const id = await makeReceipt("duplicate_flagged", OTHER_ORG_ID);
    const moved = await apply(db, receiptMachine, { id, orgId: TEST_ORG_ID }, "clearDuplicate", { actor: ALICE, record: "none" });
    expect(moved).toEqual({ applied: false, at: null });
    expect((await columns(id)).state).toBe("duplicate_flagged");
  });

  it("refuses a move the machine has no edge for", async () => {
    const id = await makeReceipt("receipt_finalized");
    expect(await apply(db, receiptMachine, { id, orgId: TEST_ORG_ID }, "discard", { actor: ALICE, record: "none" })).toEqual({ applied: false, at: "receipt_finalized" });
  });

  it("the database refuses a state the machine does not name", async () => {
    const id = await makeReceipt("uploaded");
    await expect(db.$executeRaw`UPDATE receipt_details SET state = 'archived' WHERE id = ${id}`).rejects.toThrow(/receipt_details_state_check|check constraint/);
  });

  it("the state CHECK and the stage enum name the machine's states", async () => {
    const [check] = await db.$queryRaw<{ def: string }[]>`
      SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'receipt_details_state_check'`;
    expect([...check.def.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort()).toEqual([...RECEIPT_STATES].sort());
    const [stage] = await db.$queryRaw<{ states: string[] }[]>`SELECT enum_range(NULL::receipt_state)::text[] AS states`;
    expect(stage.states).toEqual([...RECEIPT_STATES]);
  });
});
