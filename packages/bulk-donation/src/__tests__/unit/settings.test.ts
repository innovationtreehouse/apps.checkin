import { describe, expect, it } from "vitest";
import type { DbOrTx } from "../../db";
import { DEFAULT_DONATION_SETTINGS as D, readDonationSettings, settingsChanges } from "../../services/settingsService";

const finance = { isFinance: true, isBoard: false };
const board = { isFinance: false, isBoard: true };

describe("settingsChanges", () => {
  it("lets finance lower the per-run limit and only the board raise it", () => {
    expect(settingsChanges(D, { qbMaxCreatesPerRun: 10 }, finance)).toEqual({ ok: true, changes: { qbMaxCreatesPerRun: 10 } });
    expect(settingsChanges(D, { qbMaxCreatesPerRun: 60 }, finance)).toEqual({ ok: false, status: 403, message: "Raising qbMaxCreatesPerRun takes the board" });
    expect(settingsChanges(D, { qbMaxCreatesPerRun: 60 }, board)).toEqual({ ok: true, changes: { qbMaxCreatesPerRun: 60 } });
  });

  it("lets the board set the per-run limit up to 100, not above", () => {
    expect(settingsChanges(D, { qbMaxCreatesPerRun: 100 }, board)).toEqual({ ok: true, changes: { qbMaxCreatesPerRun: 100 } });
    expect(settingsChanges(D, { qbMaxCreatesPerRun: 101 }, board)).toEqual({ ok: false, status: 400, message: "qbMaxCreatesPerRun must be a whole number from 1 to 100" });
  });

  it("reads a stored per-run limit above 100 as 100", async () => {
    const client = { donationOrgSettings: { findUnique: async () => ({ qbMatchWindowDays: 7, qbMaxCreatesPerRun: 1_000 }) } } as unknown as DbOrTx;
    await expect(readDonationSettings(client, "org")).resolves.toEqual({ qbMatchWindowDays: 7, qbMaxCreatesPerRun: 100 });
  });

  it("lets finance or the board move the match window either way, from 1 to 30 days", () => {
    expect(settingsChanges(D, { qbMatchWindowDays: 30 }, finance)).toEqual({ ok: true, changes: { qbMatchWindowDays: 30 } });
    expect(settingsChanges(D, { qbMatchWindowDays: 1 }, finance)).toEqual({ ok: true, changes: { qbMatchWindowDays: 1 } });
    expect(settingsChanges(D, { qbMatchWindowDays: 30 }, board)).toEqual({ ok: true, changes: { qbMatchWindowDays: 30 } });
    expect(settingsChanges(D, { qbMatchWindowDays: 1 }, board)).toEqual({ ok: true, changes: { qbMatchWindowDays: 1 } });
    expect(settingsChanges(D, { qbMatchWindowDays: 31 }, board)).toEqual({ ok: false, status: 400, message: "qbMatchWindowDays must be a whole number from 1 to 30" });
  });

  it("refuses anyone else, unknown keys and a per-day limit", () => {
    expect(settingsChanges(D, { qbMatchWindowDays: 3 }, { isFinance: false, isBoard: false })).toEqual({ ok: false, status: 403, message: "Only finance or the board can change donation settings" });
    expect(settingsChanges(D, { other: 1 }, board)).toEqual({ ok: false, status: 400, message: 'Unknown setting "other"' });
    expect(settingsChanges(D, { qbMaxCreatesPerDay: 10 }, board)).toEqual({ ok: false, status: 400, message: 'Unknown setting "qbMaxCreatesPerDay"' });
  });

  it("refuses a name every object inherits as an unknown setting", () => {
    expect(settingsChanges(D, { toString: 5 }, board)).toEqual({ ok: false, status: 400, message: 'Unknown setting "toString"' });
  });

  it("drops values equal to the current ones", () => {
    expect(settingsChanges(D, { ...D }, finance)).toEqual({ ok: true, changes: {} });
  });

  it("refuses a patch that is not an object, after the role check", () => {
    for (const bad of [null, "x", 5, [], undefined]) {
      expect(settingsChanges(D, bad, finance)).toEqual({ ok: false, status: 400, message: "Settings must be an object" });
    }
    expect(settingsChanges(D, null, { isFinance: false, isBoard: false })).toMatchObject({ ok: false, status: 403 });
  });

  it("refuses for the first key sent when two are wrong", () => {
    const raise = { ok: false, status: 403, message: "Raising qbMaxCreatesPerRun takes the board" };
    const unknown = { ok: false, status: 400, message: 'Unknown setting "other"' };
    expect(settingsChanges(D, { qbMaxCreatesPerRun: 60, other: 1 }, finance)).toEqual(raise);
    expect(settingsChanges(D, { other: 1, qbMaxCreatesPerRun: 60 }, finance)).toEqual(unknown);
  });

  it("refuses finance a limit over the ceiling as a bad value, not as a raise", () => {
    expect(settingsChanges(D, { qbMaxCreatesPerRun: 101 }, finance)).toEqual({ ok: false, status: 400, message: "qbMaxCreatesPerRun must be a whole number from 1 to 100" });
  });
});
