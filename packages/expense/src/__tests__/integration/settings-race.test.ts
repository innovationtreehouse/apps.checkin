/** Each save of the expense settings is judged against the values saved last, including ones saved while it waits. */
import { expect, it } from "vitest";
import { backendPid, waitersBehind } from "@checkin/pg-test-harness";
import { describeDb } from "../helpers/db";
import { principal, ORG } from "../helpers/seed";
import { db, type Tx } from "../../db";
import type { ExpensePrincipal, ExpenseSettings } from "../../contract";
import { updateExpenseSettings } from "../../services/settingsService";

const FINANCE = principal(3, { isFinance: true });
const BOARD = principal(5, { isBoard: true });
const saved = () => db.expenseOrgSettings.findUniqueOrThrow({ where: { orgId: ORG } });

/** Starts `patch` while `first` is written but uncommitted, then commits `first`. Answers with the patch's result or its error. */
async function saveBehind(first: (tx: Tx) => Promise<unknown>, patch: Partial<ExpenseSettings>, by: ExpensePrincipal): Promise<unknown> {
  let saving: Promise<unknown> = Promise.resolve();
  await db.$transaction(
    async (tx) => {
      await first(tx);
      const pid = await backendPid(tx);
      saving = updateExpenseSettings(ORG, patch, by).catch((err: unknown) => err);
      await waitersBehind(db, pid);
    },
    { timeout: 15_000 },
  );
  return saving;
}

describeDb("two saves of the expense settings at once", () => {
  it("control: one after the other, finance is refused a raise of the daily limit from 30 to 40", async () => {
    await updateExpenseSettings(ORG, { qbMaxCreatesPerDay: 30 }, BOARD);
    await expect(updateExpenseSettings(ORG, { qbMaxCreatesPerDay: 40 }, FINANCE)).rejects.toMatchObject({ status: 403 });
  });

  it("the Board lowers the daily limit from 50 to 30 while finance saves 40, and it stays 30", async () => {
    await db.expenseOrgSettings.create({ data: { orgId: ORG, qbMaxCreatesPerDay: 50 } });
    const outcome = await saveBehind((tx) => tx.expenseOrgSettings.update({ where: { orgId: ORG }, data: { qbMaxCreatesPerDay: 30 } }), { qbMaxCreatesPerDay: 40 }, FINANCE);
    expect((await saved()).qbMaxCreatesPerDay).toBe(30);
    expect(outcome).toMatchObject({ status: 403 });
  });

  it("first saves: the Board's daily limit of 30 is saved while finance saves 40, and it stays 30", async () => {
    const outcome = await saveBehind((tx) => tx.expenseOrgSettings.create({ data: { orgId: ORG, qbMaxCreatesPerDay: 30 } }), { qbMaxCreatesPerDay: 40 }, FINANCE);
    expect((await saved()).qbMaxCreatesPerDay).toBe(30);
    expect(outcome).toMatchObject({ status: 403 });
  });

  it("the daily limit drops from 50 to 30 while the limit per run is raised from 25 to 40, and the raise is refused", async () => {
    await db.expenseOrgSettings.create({ data: { orgId: ORG, qbMaxCreatesPerRun: 25, qbMaxCreatesPerDay: 50 } });
    const outcome = await saveBehind((tx) => tx.expenseOrgSettings.update({ where: { orgId: ORG }, data: { qbMaxCreatesPerDay: 30 } }), { qbMaxCreatesPerRun: 40 }, BOARD);
    expect(await saved()).toMatchObject({ qbMaxCreatesPerRun: 25, qbMaxCreatesPerDay: 30 });
    expect(outcome).toMatchObject({ status: 400 });
  });
});
