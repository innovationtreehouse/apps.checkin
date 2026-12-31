/** Each save of an income cap is judged against the cap saved last, including one saved while it waits. */
import { beforeEach, expect, it } from "vitest";
import { backendPid, waitersBehind } from "@checkin/pg-test-harness";
import { describeDb } from "../helpers/db";
import { clearAll, ORG_A } from "../helpers/fixtures";
import { db } from "../../db";
import { updateIncomeSettings } from "../../services/settingsService";

const finance = { userId: 9, isFinance: true, isBoard: false };
const cap = async () => (await db.incomeOrgSettings.findUniqueOrThrow({ where: { orgId: ORG_A } })).maxCreatesPerRun;

describeDb("two saves of an income cap at once", () => {
  beforeEach(async () => {
    await clearAll();
    await db.incomeOrgSettings.create({ data: { orgId: ORG_A, maxCreatesPerRun: 80 } });
  });

  it("control: one after the other, finance is refused a raise from 10 to 50", async () => {
    await db.incomeOrgSettings.update({ where: { orgId: ORG_A }, data: { maxCreatesPerRun: 10 } });
    await expect(updateIncomeSettings(ORG_A, { maxCreatesPerRun: 50 }, finance)).rejects.toMatchObject({ status: 403 });
  });

  it("the Board lowers the cap from 80 to 10 while finance saves 50, and it stays 10", async () => {
    let saving: Promise<unknown> = Promise.resolve();
    await db.$transaction(
      async (tx) => {
        await tx.incomeOrgSettings.update({ where: { orgId: ORG_A }, data: { maxCreatesPerRun: 10 } });
        const pid = await backendPid(tx);
        saving = updateIncomeSettings(ORG_A, { maxCreatesPerRun: 50 }, finance).catch(() => null);
        await waitersBehind(db, pid);
      },
      { timeout: 15_000 },
    );
    await saving;
    expect(await cap()).toBe(10);
  });

  it("first saves: the Board's 10 is saved while finance saves 20, and it stays 10", async () => {
    await db.incomeOrgSettings.deleteMany();
    let saving: Promise<unknown> = Promise.resolve();
    await db.$transaction(
      async (tx) => {
        await tx.incomeOrgSettings.create({ data: { orgId: ORG_A, maxCreatesPerRun: 10 } });
        const pid = await backendPid(tx);
        saving = updateIncomeSettings(ORG_A, { maxCreatesPerRun: 20 }, finance).catch(() => null);
        await waitersBehind(db, pid);
      },
      { timeout: 15_000 },
    );
    await saving;
    expect(await cap()).toBe(10);
  });
});
