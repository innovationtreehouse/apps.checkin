import { MAX_INT4 } from "@checkin/component-kit/int4";
import { MAX_CREATES_PER_RUN_CEILING, MAX_MATCH_WINDOW_DAYS } from "@checkin/quickbooks";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { settingsChanges, type IncomeSettings } from "../../services/settingsService";

// The fixed seed gives every run the same inputs.
const RUNS = { seed: 20261231, numRuns: 5000 };

const LIMITS: IncomeSettings = {
  maxCreatesPerRun: MAX_CREATES_PER_RUN_CEILING,
  maxCreateCentsPerRun: MAX_INT4,
  benevityMaxCreateCentsPerRun: MAX_INT4,
  benevityMatchWindowDays: MAX_MATCH_WINDOW_DAYS,
};
const CAPS = ["maxCreatesPerRun", "maxCreateCentsPerRun", "benevityMaxCreateCentsPerRun"] as const;

// Current and sent values share a small set, so a patch often raises, lowers or repeats a setting.
const valid = (limit: number) => fc.constantFrom(1, 7, limit - 1, limit);
const sent = (limit: number) =>
  fc.oneof({ weight: 9, arbitrary: valid(limit) }, { weight: 1, arbitrary: fc.constantFrom(0, -1, 1.5, NaN, "5", null, limit + 1) });

const current: fc.Arbitrary<IncomeSettings> = fc.record({
  maxCreatesPerRun: valid(LIMITS.maxCreatesPerRun),
  maxCreateCentsPerRun: valid(LIMITS.maxCreateCentsPerRun),
  benevityMaxCreateCentsPerRun: valid(LIMITS.benevityMaxCreateCentsPerRun),
  benevityMatchWindowDays: valid(LIMITS.benevityMatchWindowDays),
});

const settingsPatch = fc.record(
  {
    maxCreatesPerRun: sent(LIMITS.maxCreatesPerRun),
    maxCreateCentsPerRun: sent(LIMITS.maxCreateCentsPerRun),
    benevityMaxCreateCentsPerRun: sent(LIMITS.benevityMaxCreateCentsPerRun),
    benevityMatchWindowDays: sent(LIMITS.benevityMatchWindowDays),
    other: fc.constant(1),
  },
  { requiredKeys: [] },
);
const patch: fc.Arbitrary<unknown> = fc.oneof({ weight: 9, arbitrary: settingsPatch }, { weight: 1, arbitrary: fc.constantFrom(null, "x") });

const actorWith = (isFinance: fc.Arbitrary<boolean>, isBoard: fc.Arbitrary<boolean>) => fc.record({ userId: fc.constant(1), isFinance, isBoard });
const anyActor = actorWith(fc.boolean(), fc.boolean());
const financeOnly = actorWith(fc.constant(true), fc.constant(false));
const neither = actorWith(fc.constant(false), fc.constant(false));

describe("settingsChanges, for any settings, patch and roles", () => {
  it("never lets finance without the board raise a cap", async () => {
    await fc.assert(
      fc.property(current, patch, financeOnly, (now, sentPatch, actor) => {
        const result = settingsChanges(now, sentPatch, actor);
        if (!result.ok) return;
        for (const cap of CAPS) expect(result.changes[cap] ?? now[cap]).toBeLessThanOrEqual(now[cap]);
      }),
      RUNS,
    );
  });

  it("refuses anyone who is neither finance nor the board with a 403", async () => {
    await fc.assert(
      fc.property(current, patch, neither, (now, sentPatch, actor) => {
        expect(settingsChanges(now, sentPatch, actor)).toMatchObject({ ok: false, status: 403 });
      }),
      RUNS,
    );
  });

  it("allows only changes that differ from the current value and are whole numbers from 1 to the setting's limit", async () => {
    await fc.assert(
      fc.property(current, patch, anyActor, (now, sentPatch, actor) => {
        const result = settingsChanges(now, sentPatch, actor);
        if (!result.ok) return;
        for (const [key, value] of Object.entries(result.changes) as [keyof IncomeSettings, number][]) {
          expect(value).not.toBe(now[key]);
          expect(Number.isInteger(value)).toBe(true);
          expect(value).toBeGreaterThanOrEqual(1);
          expect(value).toBeLessThanOrEqual(LIMITS[key]);
        }
      }),
      RUNS,
    );
  });

  it("is tried on inputs that reach every outcome", async () => {
    const inputs = await fc.sample(fc.record({ now: current, sentPatch: patch, actor: anyActor }), RUNS);
    const outcomes = inputs.flatMap(({ now, sentPatch, actor }) => {
      const result = settingsChanges(now, sentPatch, actor);
      if (!result.ok) return [`${result.status} ${result.message.replace(/(max|benevity)\w+/, "KEY")}`];

      const changes = Object.entries(result.changes) as [keyof IncomeSettings, number][];
      if (changes.length === 0) return ["nothing to change"];
      const who = actor.isBoard ? "board" : "finance";
      const moves = changes.map(([key, value]) => `${who} ${value > now[key] ? "raises" : "lowers"} ${key === "benevityMatchWindowDays" ? "the window" : "a cap"}`);
      return changes.length > 1 ? [...moves, "several changes"] : moves;
    });
    expect(new Set(outcomes)).toEqual(
      new Set([
        "nothing to change",
        "several changes",
        "finance lowers a cap",
        "finance raises the window",
        "finance lowers the window",
        "board raises a cap",
        "board lowers a cap",
        "board raises the window",
        "board lowers the window",
        "403 Only finance or the board can change income settings",
        "403 Raising KEY takes the board",
        "400 Settings must be an object",
        '400 Unknown setting "other"',
        "400 KEY must be a positive whole number",
        `400 KEY must be at most ${MAX_CREATES_PER_RUN_CEILING}`,
        `400 KEY must be at most ${MAX_MATCH_WINDOW_DAYS}`,
      ]),
    );
  });
});
