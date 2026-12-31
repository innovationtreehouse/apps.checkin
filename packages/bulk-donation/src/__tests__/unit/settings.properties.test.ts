import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MAX_CREATES_PER_RUN_CEILING, MAX_MATCH_WINDOW_DAYS } from "@checkin/quickbooks";
import { settingsChanges, type DonationSettings, type DonationSettingsRoles } from "../../services/settingsService";

// The fixed seed gives every run the same inputs.
const RUNS = { seed: 20261231, numRuns: 5_000 };

const LIMITS: DonationSettings = { qbMatchWindowDays: MAX_MATCH_WINDOW_DAYS, qbMaxCreatesPerRun: MAX_CREATES_PER_RUN_CEILING };

interface Scenario {
  current: DonationSettings;
  patch: Record<string, unknown>;
  roles: DonationSettingsRoles;
}

const notWholeNumber: fc.Arbitrary<unknown> = fc.constantFrom<unknown>(1.5, NaN, Infinity, "5", true, null, undefined);

// Values sit around the current value and both ends of the range, so raises, lowerings, equal and out-of-range values are all common.
const valueFor = (current: number, limit: number): fc.Arbitrary<unknown> =>
  fc.oneof(
    { weight: 4, arbitrary: fc.constantFrom(current - 1, current, current + 1) },
    { weight: 2, arbitrary: fc.constantFrom(0, 1, limit, limit + 1) },
    { weight: 2, arbitrary: fc.integer({ min: 1, max: limit }) },
    { weight: 1, arbitrary: notWholeNumber },
  );

const unknownKey: fc.Arbitrary<string> = fc.constantFrom("other", "qbMaxCreatesPerDay", ...Object.getOwnPropertyNames(Object.prototype));

const patchFor = (current: DonationSettings): fc.Arbitrary<Record<string, unknown>> => {
  const settingEntry = (key: keyof DonationSettings): fc.Arbitrary<[string, unknown]> => fc.tuple(fc.constant(key), valueFor(current[key], LIMITS[key]));
  const unknownEntry: fc.Arbitrary<[string, unknown]> = fc.tuple(unknownKey, fc.integer({ min: 1, max: 30 }));
  return fc
    .uniqueArray(
      fc.oneof(
        { weight: 3, arbitrary: settingEntry("qbMaxCreatesPerRun") },
        { weight: 3, arbitrary: settingEntry("qbMatchWindowDays") },
        { weight: 1, arbitrary: unknownEntry },
      ),
      { selector: ([key]) => key, maxLength: 3 },
    )
    .map((entries) => Object.fromEntries(entries));
};

const scenario: fc.Arbitrary<Scenario> = fc
  .record({
    qbMatchWindowDays: fc.integer({ min: 1, max: LIMITS.qbMatchWindowDays }),
    qbMaxCreatesPerRun: fc.integer({ min: 1, max: LIMITS.qbMaxCreatesPerRun }),
  })
  .chain((current) =>
    fc.record({
      current: fc.constant(current),
      patch: patchFor(current),
      roles: fc.record({ isFinance: fc.boolean(), isBoard: fc.boolean() }),
    }),
  );

const changedKeys = (changes: Partial<DonationSettings>) => Object.keys(changes) as (keyof DonationSettings)[];
const hasUnknownKey = (patch: Record<string, unknown>) => Object.keys(patch).some((key) => !Object.hasOwn(LIMITS, key));

const checkEveryScenario = (check: (s: Scenario, result: ReturnType<typeof settingsChanges>) => void) =>
  fc.assert(
    fc.property(scenario, (s) => check(s, settingsChanges(s.current, s.patch, s.roles))),
    RUNS,
  );

/** What a scenario exercises, named for the test that checks every outcome is reached. */
function outcomesOf({ current, patch, roles }: Scenario): string[] {
  const result = settingsChanges(current, patch, roles);
  if (!result.ok) {
    if (!roles.isFinance && !roles.isBoard) return ["refused role"];
    if (result.status === 403) return ["refused raise"];
    return [result.message.startsWith("Unknown setting") ? "unknown key" : "bad value"];
  }
  const who = roles.isBoard ? "board" : "finance";
  const keys = changedKeys(result.changes);
  const reached = keys.map((key) => `${who} ${Number(result.changes[key]) > current[key] ? "raises" : "lowers"} ${key}`);
  if (keys.length > 1) reached.push("several changes");
  if (keys.length < Object.keys(patch).length) reached.push("equal value");
  return reached;
}

describe("settingsChanges, for any current settings, patch and roles", () => {
  it("never lets finance without the board raise the per-run limit", async () => {
    await checkEveryScenario(({ current, roles }, result) => {
      if (roles.isBoard || !result.ok) return;
      expect(result.changes.qbMaxCreatesPerRun ?? current.qbMaxCreatesPerRun).toBeLessThanOrEqual(current.qbMaxCreatesPerRun);
    });
  });

  it("always refuses someone who is neither finance nor the board with 403", async () => {
    await checkEveryScenario(({ roles }, result) => {
      if (roles.isFinance || roles.isBoard) return;
      expect(result).toMatchObject({ ok: false, status: 403 });
    });
  });

  it("allows only changes that differ from the current value and are whole numbers from 1 to the setting's limit", async () => {
    await checkEveryScenario(({ current }, result) => {
      if (!result.ok) return;
      for (const key of changedKeys(result.changes)) {
        const value = result.changes[key];
        expect(value).not.toBe(current[key]);
        expect(Number.isInteger(value)).toBe(true);
        expect(value).toBeGreaterThanOrEqual(1);
        expect(value).toBeLessThanOrEqual(LIMITS[key]);
      }
    });
  });

  it("never allows a patch with an unknown key, including names every object inherits", async () => {
    await checkEveryScenario(({ patch }, result) => {
      if (hasUnknownKey(patch)) expect(result.ok).toBe(false);
    });
  });

  it("is tried on inputs that reach every outcome", async () => {
    const outcomes = (await fc.sample(scenario, RUNS)).flatMap(outcomesOf);
    expect(new Set(outcomes)).toEqual(
      new Set([
        "finance lowers qbMaxCreatesPerRun",
        "finance lowers qbMatchWindowDays",
        "finance raises qbMatchWindowDays",
        "board lowers qbMaxCreatesPerRun",
        "board raises qbMaxCreatesPerRun",
        "board lowers qbMatchWindowDays",
        "board raises qbMatchWindowDays",
        "several changes",
        "equal value",
        "refused raise",
        "refused role",
        "unknown key",
        "bad value",
      ]),
    );
  });
});
