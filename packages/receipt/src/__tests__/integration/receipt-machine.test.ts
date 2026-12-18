/** The receipt machine on the lifecycle engine, against Postgres: its scope, its two state columns, and the database's copy of its states. */
import type { ReceiptState } from "@checkin/receipt-types";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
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
    data: { id, orgId, uploadedByUserId: ALICE.id, fileHash: randomUUID(), mimeType: "text/plain", details: { create: { orgId, state, legacyState: state } } },
  });
  return id;
}

const columns = (id: string) => db.receiptDetail.findUniqueOrThrow({ where: { id }, select: { state: true, legacyState: true } });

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
    expect(await columns(id)).toEqual({ state: "uploaded", legacyState: "uploaded" });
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

const STAGE_NOT_NULL_SQL = readFileSync(join(__dirname, "../../../prisma/migrations/20261218120000_receipt_stage_not_null/migration.sql"), "utf8");

/** Runs the stage migration's statements outside its BEGIN/COMMIT, one per call. */
async function makeStageNotNull(): Promise<void> {
  const statements = STAGE_NOT_NULL_SQL.replace(/^\s*--.*$/gm, "").split(";").map((s) => s.trim());
  for (const statement of statements.filter((s) => s && s !== "BEGIN" && s !== "COMMIT")) await db.$executeRawUnsafe(statement);
}

const stored = async (id: string) =>
  (await db.$queryRaw<{ state: string; stage: string | null }[]>`SELECT state, stage::text AS stage FROM receipt_details WHERE id = ${id}`)[0];

describeDb("the stage column's NOT NULL migration", () => {
  it("copies the text state into every stage that differs from it, then refuses a null stage", async () => {
    // The schema before the migration: a nullable stage, which code that writes only the text column leaves behind.
    await db.$executeRaw`ALTER TABLE receipt_details ALTER COLUMN stage DROP NOT NULL`;
    try {
      const unset = await makeReceipt("ocr_queued");
      const stale = await makeReceipt("uploaded");
      const current = await makeReceipt("rejected");
      await db.$executeRaw`UPDATE receipt_details SET stage = NULL WHERE id = ${unset}`;
      await db.$executeRaw`UPDATE receipt_details SET state = 'financial_review' WHERE id = ${stale}`;

      await makeStageNotNull();

      expect(await stored(unset)).toEqual({ state: "ocr_queued", stage: "ocr_queued" });
      expect(await stored(stale)).toEqual({ state: "financial_review", stage: "financial_review" });
      expect(await stored(current)).toEqual({ state: "rejected", stage: "rejected" });
      await expect(db.$executeRaw`UPDATE receipt_details SET stage = NULL WHERE id = ${current}`).rejects.toThrow(/null value|not-null/);
    } finally {
      await db.$executeRaw`ALTER TABLE receipt_details ALTER COLUMN stage SET NOT NULL`;
    }
  });

  it("leaves the stage column NOT NULL, defaulting to uploaded", async () => {
    const [column] = await db.$queryRaw<{ nullable: string; fallback: string }[]>`
      SELECT is_nullable AS nullable, column_default AS fallback FROM information_schema.columns
      WHERE table_name = 'receipt_details' AND column_name = 'stage'`;
    expect(column).toEqual({ nullable: "NO", fallback: "'uploaded'::receipt_state" });
  });
});
