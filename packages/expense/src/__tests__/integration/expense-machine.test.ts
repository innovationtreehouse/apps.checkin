/** The expense machine on the lifecycle engine, against Postgres: its scope, its state column, and the database's copy of its states. */
import { apply } from "@checkin/lifecycle";
import { expect, it } from "vitest";
import { db } from "../../db";
import { EXPENSE_STATES, expenseMachine } from "../../workflows/expense.machine";
import { describeDb } from "../helpers/db";
import { ORG, seedExpense } from "../helpers/seed";

const ACTOR = { userId: 3, username: "finance" };
const stateOf = async (id: string) => (await db.expense.findUniqueOrThrow({ where: { id } })).state;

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
    await expect(db.$executeRaw`UPDATE expenses SET stage = 'archived' WHERE id = ${id}`).rejects.toThrow(/invalid input value for enum/);
  });

  it("the stage enum names the machine's states", async () => {
    const [stage] = await db.$queryRaw<{ states: string[] }[]>`SELECT enum_range(NULL::expense_state)::text[] AS states`;
    expect(stage.states).toEqual([...EXPENSE_STATES]);
  });
});

describeDb("the stage column", () => {
  it("is NOT NULL and defaults to pending", async () => {
    const [column] = await db.$queryRaw<{ nullable: string; fallback: string }[]>`
      SELECT is_nullable AS nullable, column_default AS fallback FROM information_schema.columns
      WHERE table_name = 'expenses' AND column_name = 'stage'`;
    expect(column).toEqual({ nullable: "NO", fallback: "'pending'::expense_state" });
  });
});
