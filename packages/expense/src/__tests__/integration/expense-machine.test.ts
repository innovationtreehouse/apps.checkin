/** The expense machine on the lifecycle engine, against Postgres: its scope, its state column, the unused text column beside it, and the database's copy of its states. */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { apply, create } from "@checkin/lifecycle";
import { expect, it } from "vitest";
import { db } from "../../db";
import { EXPENSE_STATES, expenseMachine } from "../../workflows/expense.machine";
import { describeDb } from "../helpers/db";
import { ORG, seedExpense } from "../helpers/seed";

const ACTOR = { userId: 3, username: "finance" };
const stateOf = async (id: string) => (await db.expense.findUniqueOrThrow({ where: { id } })).state;

/** Both columns as the database names them: the client's `state` is the column `stage`. */
const stored = async (id: string) =>
  (await db.$queryRaw<{ state: string | null; stage: string | null }[]>`SELECT state, stage::text AS stage FROM expenses WHERE id = ${id}`)[0];

describeDb("expense machine on the engine", () => {
  it("moves an expense and audits it as the caller words it", async () => {
    const id = await seedExpense({ state: "qb_error" });
    const record = { action: "qb_resubmitted" as const, valueBefore: "qb_error", valueAfter: "qb_pending", lineItemId: null, notes: null };
    const moved = await apply(db, expenseMachine, { id, orgId: ORG }, "resubmit", { actor: ACTOR, record: () => record });
    expect(moved).toEqual({ applied: true, moved: true, from: "qb_error", to: "qb_pending" });
    expect(await stateOf(id)).toBe("qb_pending");
    const rows = await db.expenseAuditLog.findMany({ where: { expenseId: id } });
    expect(rows).toMatchObject([{ action: "qb_resubmitted", fieldChanged: "state", valueBefore: "qb_error", valueAfter: "qb_pending", userId: 3 }]);
  });

  it("refuses an expense of another organisation", async () => {
    const id = await seedExpense({ state: "qb_error", orgId: "org-other" });
    expect(await apply(db, expenseMachine, { id, orgId: ORG }, "resubmit", { actor: ACTOR, record: "none" })).toEqual({ applied: false, at: null });
    expect(await stateOf(id)).toBe("qb_error");
  });

  it("refuses a move the machine has no edge for", async () => {
    const id = await seedExpense({ state: "capital_review" });
    expect(await apply(db, expenseMachine, { id, orgId: ORG }, "reopenApproval", { actor: ACTOR, record: "none" })).toEqual({ applied: false, at: "capital_review" });
  });

  it("the database refuses a state the machine does not name", async () => {
    const id = await seedExpense();
    await expect(db.$executeRaw`UPDATE expenses SET state = 'archived' WHERE id = ${id}`).rejects.toThrow(/expenses_state_check|check constraint/);
  });

  it("the state CHECK and the stage enum name the machine's states", async () => {
    const [check] = await db.$queryRaw<{ def: string }[]>`
      SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'expenses_state_check'`;
    expect([...check.def.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort()).toEqual([...EXPENSE_STATES].sort());
    const [stage] = await db.$queryRaw<{ states: string[] }[]>`SELECT enum_range(NULL::expense_state)::text[] AS states`;
    expect(stage.states).toEqual([...EXPENSE_STATES]);
  });
});

describeDb("the unused text column", () => {
  it("stays null through a create and a move, and no read returns it", async () => {
    const id = randomUUID();
    await create(db, expenseMachine, { id, orgId: ORG, submitterId: 1, receiptTotalCents: 100, submittedAt: new Date() }, "pending");
    expect(await stored(id)).toEqual({ state: null, stage: "pending" });
    await apply(db, expenseMachine, { id, orgId: ORG }, "startOwnerApproval", { actor: ACTOR, record: "none" });
    expect(await stored(id)).toEqual({ state: null, stage: "owner_approval" });
    const row = await db.expense.findUniqueOrThrow({ where: { id } });
    expect(row.state).toBe("owner_approval");
    expect(row).not.toHaveProperty("stateText");
  });

  it("can be dropped with an expense still created, read and moved", async () => {
    const rolledBack = new Error("rolled back");
    const run = db.$transaction(async (tx) => {
      await tx.$executeRaw`ALTER TABLE expenses DROP COLUMN state`;
      const id = randomUUID();
      await create(tx, expenseMachine, { id, orgId: ORG, submitterId: 1, receiptTotalCents: 100, submittedAt: new Date() }, "pending");
      await apply(tx, expenseMachine, { id, orgId: ORG }, "startOwnerApproval", { actor: ACTOR, record: "none" });
      expect((await tx.expense.findUniqueOrThrow({ where: { id } })).state).toBe("owner_approval");
      throw rolledBack;
    });
    await expect(run).rejects.toBe(rolledBack);
  });
});

const STAGE_NOT_NULL_SQL = readFileSync(join(__dirname, "../../../prisma/migrations/20261222120000_expense_stage_not_null/migration.sql"), "utf8");

/** Runs the stage migration's statements outside its BEGIN/COMMIT, one per call. */
async function makeStageNotNull(): Promise<void> {
  const statements = STAGE_NOT_NULL_SQL.replace(/^\s*--.*$/gm, "").split(";").map((s) => s.trim());
  for (const statement of statements.filter((s) => s && s !== "BEGIN" && s !== "COMMIT")) await db.$executeRawUnsafe(statement);
}

describeDb("the stage column's NOT NULL migration", () => {
  it("copies the text state into every stage that differs from it, then refuses a null stage", async () => {
    // The schema before the migration: no index, and a nullable stage, which code that writes only the text column leaves behind.
    await db.$executeRaw`DROP INDEX expenses_org_id_stage_submitted_at_idx`;
    await db.$executeRaw`ALTER TABLE expenses ALTER COLUMN stage DROP NOT NULL`;
    const unset = await seedExpense({ state: "owner_approval" });
    const stale = await seedExpense({ state: "pending" });
    const current = await seedExpense({ state: "rejected" });
    await db.$executeRaw`UPDATE expenses SET state = stage::text`;
    await db.$executeRaw`UPDATE expenses SET stage = NULL WHERE id = ${unset}`;
    await db.$executeRaw`UPDATE expenses SET state = 'qb_pending' WHERE id = ${stale}`;

    await makeStageNotNull();

    expect(await stored(unset)).toEqual({ state: "owner_approval", stage: "owner_approval" });
    expect(await stored(stale)).toEqual({ state: "qb_pending", stage: "qb_pending" });
    expect(await stored(current)).toEqual({ state: "rejected", stage: "rejected" });
    await expect(db.$executeRaw`UPDATE expenses SET stage = NULL WHERE id = ${current}`).rejects.toThrow(/null value|not-null/);
  });

  it("leaves the stage column NOT NULL, defaulting to pending", async () => {
    const [column] = await db.$queryRaw<{ nullable: string; fallback: string }[]>`
      SELECT is_nullable AS nullable, column_default AS fallback FROM information_schema.columns
      WHERE table_name = 'expenses' AND column_name = 'stage'`;
    expect(column).toEqual({ nullable: "NO", fallback: "'pending'::expense_state" });
  });
});
