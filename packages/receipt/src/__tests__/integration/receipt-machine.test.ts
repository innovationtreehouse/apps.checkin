/** The receipt machine on the lifecycle engine, against Postgres: its scope, its state column, and the database's copy of its states. */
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
    data: { id, orgId, uploadedByUserId: ALICE.id, fileHash: randomUUID(), mimeType: "text/plain", details: { create: { orgId, stage: state } } },
  });
  return id;
}

const stageOf = async (id: string) => (await db.receiptDetail.findUniqueOrThrow({ where: { id } })).stage;

beforeEach(async () => {
  await clearAll();
  configure();
});

describeDb("receipt machine on the engine", () => {
  it("moves a receipt and audits it as the caller words it", async () => {
    const id = await makeReceipt("duplicate_flagged");
    const moved = await apply(db, receiptMachine, { id, orgId: TEST_ORG_ID }, "clearDuplicate", {
      actor: ALICE,
      record: () => ({ action: "duplicate_cleared" as const }),
    });
    expect(moved).toEqual({ applied: true, moved: true, from: "duplicate_flagged", to: "uploaded" });
    expect(await stageOf(id)).toBe("uploaded");
    expect(await actions(id)).toContain("duplicate_cleared");
  });

  it("refuses a receipt of another organisation", async () => {
    const id = await makeReceipt("duplicate_flagged", OTHER_ORG_ID);
    const moved = await apply(db, receiptMachine, { id, orgId: TEST_ORG_ID }, "clearDuplicate", { actor: ALICE, record: "none" });
    expect(moved).toEqual({ applied: false, at: null });
    expect(await stageOf(id)).toBe("duplicate_flagged");
  });

  it("refuses a move the machine has no edge for", async () => {
    const id = await makeReceipt("receipt_finalized");
    expect(await apply(db, receiptMachine, { id, orgId: TEST_ORG_ID }, "discard", { actor: ALICE, record: "none" })).toEqual({ applied: false, at: "receipt_finalized" });
  });

  it("the database refuses a state the machine does not name", async () => {
    const id = await makeReceipt("uploaded");
    await expect(db.$executeRaw`UPDATE receipt_details SET stage = 'archived' WHERE id = ${id}`).rejects.toThrow(/invalid input value for enum/);
  });

  it("the stage enum names the machine's states", async () => {
    const [stage] = await db.$queryRaw<{ states: string[] }[]>`SELECT enum_range(NULL::receipt_state)::text[] AS states`;
    expect(stage.states).toEqual([...RECEIPT_STATES]);
  });
});

describeDb("the stage column", () => {
  it("is NOT NULL and defaults to uploaded", async () => {
    const [column] = await db.$queryRaw<{ nullable: string; fallback: string }[]>`
      SELECT is_nullable AS nullable, column_default AS fallback FROM information_schema.columns
      WHERE table_name = 'receipt_details' AND column_name = 'stage'`;
    expect(column).toEqual({ nullable: "NO", fallback: "'uploaded'::receipt_state" });
  });
});
