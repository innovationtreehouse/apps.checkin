import { beforeEach, describe, expect, it } from "vitest";
import { configureIncome } from "../../runtime";
import { matchWindow } from "../../lib/reconcile";
import type { TxClient } from "../../lib/audit";
import { DEFAULT_INCOME_SETTINGS, readIncomeSettings, settingsChanges } from "../../services/settingsService";

const finance = { userId: 1, isFinance: true, isBoard: false };
const board = { userId: 2, isFinance: false, isBoard: true };

describe("settingsChanges", () => {
  it("lets finance lower a cap and refuses finance a raise", () => {
    expect(settingsChanges(DEFAULT_INCOME_SETTINGS, { maxCreatesPerRun: 10 }, finance)).toEqual({ ok: true, changes: { maxCreatesPerRun: 10 } });
    expect(settingsChanges(DEFAULT_INCOME_SETTINGS, { maxCreateCentsPerRun: 3_000_000 }, finance)).toEqual({ ok: false, status: 403, message: "Raising maxCreateCentsPerRun takes the board" });
  });

  it("lets the board raise a cap", () => {
    expect(settingsChanges(DEFAULT_INCOME_SETTINGS, { maxCreateCentsPerRun: 3_000_000 }, board)).toEqual({ ok: true, changes: { maxCreateCentsPerRun: 3_000_000 } });
  });

  it("refuses anyone else, unknown keys and values that are not positive whole numbers", () => {
    expect(settingsChanges(DEFAULT_INCOME_SETTINGS, { maxCreatesPerRun: 1 }, { userId: 3, isFinance: false, isBoard: false })).toEqual({ ok: false, status: 403, message: "Only finance or the board can change income settings" });
    expect(settingsChanges(DEFAULT_INCOME_SETTINGS, { other: 1 }, board)).toEqual({ ok: false, status: 400, message: 'Unknown setting "other"' });
    for (const bad of [0, -1, 1.5, "5", null]) {
      expect(settingsChanges(DEFAULT_INCOME_SETTINGS, { maxCreatesPerRun: bad }, board)).toEqual({ ok: false, status: 400, message: "maxCreatesPerRun must be a positive whole number" });
    }
  });

  it("lets the board set the per-run count up to 100, not above", () => {
    expect(settingsChanges(DEFAULT_INCOME_SETTINGS, { maxCreatesPerRun: 100 }, board)).toEqual({ ok: true, changes: { maxCreatesPerRun: 100 } });
    expect(settingsChanges(DEFAULT_INCOME_SETTINGS, { maxCreatesPerRun: 101 }, board)).toEqual({ ok: false, status: 400, message: "maxCreatesPerRun must be at most 100" });
  });

  it("reads a stored per-run count above 100 as 100", async () => {
    const stored = { ...DEFAULT_INCOME_SETTINGS, maxCreatesPerRun: 2_147_483_647 };
    const client = { incomeOrgSettings: { findUnique: async () => stored } } as unknown as TxClient;
    await expect(readIncomeSettings(client, "org")).resolves.toEqual({ ...stored, maxCreatesPerRun: 100 });
  });

  it("caps Benevity's cents on their own, under the same lower-only rule", () => {
    expect(settingsChanges(DEFAULT_INCOME_SETTINGS, { benevityMaxCreateCentsPerRun: 1_000 }, finance)).toEqual({ ok: true, changes: { benevityMaxCreateCentsPerRun: 1_000 } });
    expect(settingsChanges(DEFAULT_INCOME_SETTINGS, { benevityMaxCreateCentsPerRun: 3_000_000 }, finance)).toEqual({ ok: false, status: 403, message: "Raising benevityMaxCreateCentsPerRun takes the board" });
  });

  it("lets finance move the Benevity window either way, from 1 to 30 days", () => {
    expect(settingsChanges(DEFAULT_INCOME_SETTINGS, { benevityMatchWindowDays: 30 }, finance)).toEqual({ ok: true, changes: { benevityMatchWindowDays: 30 } });
    expect(settingsChanges(DEFAULT_INCOME_SETTINGS, { benevityMatchWindowDays: 1 }, finance)).toEqual({ ok: true, changes: { benevityMatchWindowDays: 1 } });
    expect(settingsChanges(DEFAULT_INCOME_SETTINGS, { benevityMatchWindowDays: 31 }, board)).toEqual({ ok: false, status: 400, message: "benevityMatchWindowDays must be at most 30" });
    expect(settingsChanges(DEFAULT_INCOME_SETTINGS, { benevityMatchWindowDays: 0 }, board)).toEqual({ ok: false, status: 400, message: "benevityMatchWindowDays must be a positive whole number" });
  });

  it("drops values equal to the current ones", () => {
    expect(settingsChanges(DEFAULT_INCOME_SETTINGS, { maxCreatesPerRun: 25 }, finance)).toEqual({ ok: true, changes: {} });
  });

  it("refuses a patch that is not an object, after the role check", () => {
    for (const bad of [null, "x", 5, [], undefined]) {
      expect(settingsChanges(DEFAULT_INCOME_SETTINGS, bad, finance)).toEqual({ ok: false, status: 400, message: "Settings must be an object" });
    }
    expect(settingsChanges(DEFAULT_INCOME_SETTINGS, null, { userId: 3, isFinance: false, isBoard: false })).toMatchObject({ ok: false, status: 403 });
  });

  it("refuses for the first key sent when two are wrong", () => {
    const raise = { ok: false, status: 403, message: "Raising maxCreateCentsPerRun takes the board" };
    const unknown = { ok: false, status: 400, message: 'Unknown setting "other"' };
    expect(settingsChanges(DEFAULT_INCOME_SETTINGS, { maxCreateCentsPerRun: 3_000_000, other: 1 }, finance)).toEqual(raise);
    expect(settingsChanges(DEFAULT_INCOME_SETTINGS, { other: 1, maxCreateCentsPerRun: 3_000_000 }, finance)).toEqual(unknown);
  });

  it("refuses finance a count over the ceiling as a bad value, not as a raise", () => {
    expect(settingsChanges(DEFAULT_INCOME_SETTINGS, { maxCreatesPerRun: 101 }, finance)).toEqual({ ok: false, status: 400, message: "maxCreatesPerRun must be at most 100" });
  });
});

describe("matchWindow", () => {
  beforeEach(() => configureIncome({}));

  it("opens 2 days before the payout by default, for QuickBooks dates that run early", () => {
    expect(matchWindow("2026-06-10")).toEqual({ from: "2026-06-08", to: "2026-06-17" });
  });

  it("takes the org's Benevity window on both sides", () => {
    expect(matchWindow("2026-06-10", "benevity", 3)).toEqual({ from: "2026-06-07", to: "2026-06-13" });
  });

  it("takes a configured grace", () => {
    configureIncome({ dateGraceDays: 0 });
    expect(matchWindow("2026-06-10").from).toBe("2026-06-10");
  });
});
