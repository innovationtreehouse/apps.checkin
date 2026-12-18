/** The expense machine on the lifecycle engine, against Postgres: its scope, its two state columns, and the database's copy of its states. */
import { apply } from "@checkin/lifecycle";
import { expect, it } from "vitest";
import { db } from "../../db";
import { EXPENSE_STATES, expenseMachine } from "../../workflows/expense.machine";
import { describeDb } from "../helpers/db";
import { ORG, seedExpense } from "../helpers/seed";

const ACTOR = { userId: 3, username: "finance" };
const columns = (id: string) => db.expense.findUniqueOrThrow({ where: { id }, select: { state: true, stage: true } });

describeDb("expense machine on the engine", () => {
  it("moves an expense in both state columns and audits it as the caller words it", async () => {
    const id = await seedExpense({ state: "qb_error" });
    const record = { action: "qb_resubmitted", valueBefore: "qb_error", valueAfter: "qb_pending", lineItemId: null, notes: null };
    const moved = await apply(db, expenseMachine, { id, orgId: ORG }, "resubmit", { actor: ACTOR, record: () => record });
    expect(moved).toEqual({ applied: true, moved: true, from: "qb_error", to: "qb_pending" });
    expect(await columns(id)).toEqual({ state: "qb_pending", stage: "qb_pending" });
    const rows = await db.expenseAuditLog.findMany({ where: { expenseId: id } });
    expect(rows).toMatchObject([{ action: "qb_resubmitted", fieldChanged: "state", valueBefore: "qb_error", valueAfter: "qb_pending", userId: 3 }]);
  });

  it("refuses an expense of another organisation", async () => {
    const id = await seedExpense({ state: "qb_error", orgId: "org-other" });
    expect(await apply(db, expenseMachine, { id, orgId: ORG }, "resubmit", { actor: ACTOR, record: "none" })).toEqual({ applied: false, at: null });
    expect((await columns(id)).state).toBe("qb_error");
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
