import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { qbKey } from "../client";
import { findMatch, type MatchCandidate, type MatchRequest, type MatchResult } from "../match";

// The fixed seed gives every run the same inputs.
const RUNS = { seed: 20261230, numRuns: 10_000 };

const OWN = qbKey("payout", "1");
const OTHER = qbKey("payout", "2");
const IDS = ["1", "2", "3", "4", "5", "6"];
const DAYS = ["2025-03-01", "2025-03-02", "2025-03-03", "2025-03-04", "2025-03-05"];

// Every value comes from a small set, so candidates often match the request, tie or miss by one field.
const candidate: fc.Arbitrary<MatchCandidate> = fc.record({
  id: fc.constantFrom(...IDS),
  date: fc.constantFrom(...DAYS),
  amountCents: fc.constantFrom(0, 123_45, 99_00),
  ref: fc.constantFrom(undefined, "35", "36"),
  appKey: fc.constantFrom(undefined, undefined, OWN, OTHER, `${OWN} ${OTHER}`, `${OTHER} ${OWN}`),
});

const someIds = fc.subarray(IDS, { maxLength: 2 }).map((ids) => new Set(ids));

const request: fc.Arbitrary<MatchRequest> = fc.record({
  date: fc.constantFrom(...DAYS),
  amountCents: fc.constantFrom(0, 123_45),
  ref: fc.constantFrom(undefined, "35"),
  key: fc.constant(OWN),
  // DAYS reaches past both ends of each window.
  window: fc.constantFrom({ from: DAYS[1], to: DAYS[3] }, { from: DAYS[2], to: DAYS[2] }),
  claimedIds: someIds,
  excludedIds: someIds,
});

const scenario = fc.record({
  candidates: fc.uniqueArray(candidate, { selector: (c) => c.id, maxLength: 5 }),
  req: request,
});

const reordered = scenario.chain(({ candidates, req }) =>
  fc.record({
    candidates: fc.constant(candidates),
    shuffled: fc.shuffledSubarray(candidates, { minLength: candidates.length }),
    req: fc.constant(req),
  }),
);

const checkEveryFoundEntry = (check: (entry: MatchCandidate, req: MatchRequest) => void) =>
  fc.assert(
    fc.property(scenario, ({ candidates, req }) => {
      const result = findMatch(candidates, req);
      if (result.kind === "found") check(result.entry, req);
    }),
    RUNS,
  );

const withoutIdOrder = (result: MatchResult) => (result.kind === "ambiguous" ? new Set(result.ids) : result);

describe("findMatch, for any candidates and request", () => {
  it("never finds a claimed or excluded entry", async () => {
    await checkEveryFoundEntry((entry, req) => {
      expect(req.claimedIds.has(entry.id)).toBe(false);
      expect(req.excludedIds.has(entry.id)).toBe(false);
    });
  });

  it("finds only an entry with the exact amount, a date inside the window and the request's ref when set", async () => {
    await checkEveryFoundEntry((entry, req) => {
      expect(entry.amountCents).toBe(req.amountCents);
      expect(entry.date >= req.window.from && entry.date <= req.window.to).toBe(true);
      if (req.ref !== undefined) expect(entry.ref).toBe(req.ref);
    });
  });

  it("gives the same answer whatever order the candidates come in", async () => {
    await fc.assert(
      fc.property(reordered, ({ candidates, shuffled, req }) => {
        expect(withoutIdOrder(findMatch(shuffled, req))).toEqual(withoutIdOrder(findMatch(candidates, req)));
      }),
      RUNS,
    );
  });

  it("never finds an entry carrying another record's key", async () => {
    await checkEveryFoundEntry((entry, req) => {
      const otherKeys = (entry.appKey?.split(" ") ?? []).filter((key) => key !== req.key);
      expect(otherKeys).toEqual([]);
    });
  });

  it("is tried on inputs that reach every outcome", async () => {
    const outcomes = (await fc.sample(scenario, RUNS)).flatMap(({ candidates, req }) => {
      const result = findMatch(candidates, req);
      if (result.kind === "found") return [`found by ${result.via}`];
      if (result.kind === "not-found") return [result.kind];

      const reached: string[] = [result.kind];
      const ifAllFree = findMatch(candidates, { ...req, claimedIds: new Set(), excludedIds: new Set() });
      if (ifAllFree.kind === "found" && ifAllFree.via === "key") reached.push("own entry claimed or excluded");
      const tied = candidates.filter((c) => result.ids.includes(c.id));
      if (tied.every((c) => c.appKey === undefined)) reached.push("tie between hand entries");
      return reached;
    });
    expect(new Set(outcomes)).toEqual(
      new Set([
        "found by key",
        "found by amount",
        "ambiguous",
        "own entry claimed or excluded",
        "tie between hand entries",
        "not-found",
      ]),
    );
  });
});
