import * as fc from "fast-check";
import { describe, it, expect } from "vitest";
import { allocateCents, centsToDecimalString, dollarsToCents, sumCents } from "./index";

// The fixed seed gives every run the same inputs.
const RUNS = { seed: 20261228, numRuns: 1000 };

const between = (limit: number) => fc.integer({ min: -limit, max: limit });

// Weights that nearly cancel make a part as large as total × weight; these limits keep every part and sum a safe integer.
const total = between(1_000_000);
const anyWeights = fc.array(between(1_000_000), { minLength: 1, maxLength: 20 });

// Random weights rarely cancel, so the last one here brings the sum to 0, 1 or -1.
const cancellingWeights = fc
  .tuple(fc.array(between(50_000), { maxLength: 19 }), fc.constantFrom(0, 1, -1))
  .map(([weights, sum]) => [...weights, sum - sumCents(...weights)]);

const magnitude = (n: bigint) => (n < 0n ? -n : n);

describe("allocateCents", () => {
  it("gives one part per weight, summing to the total, each under a cent from its exact share", async () => {
    await fc.assert(
      fc.property(total, fc.oneof(anyWeights, cancellingWeights), (totalCents, weights) => {
        const parts = allocateCents(totalCents, weights);
        expect(parts).toHaveLength(weights.length);
        expect(sumCents(...parts)).toBe(totalCents);

        const weightSum = weights.reduce((sum, w) => sum + BigInt(w), 0n);
        const equalSplit = weightSum === 0n;
        const denominator = equalSplit ? BigInt(weights.length) : weightSum;
        parts.forEach((part, i) => {
          const numerator = BigInt(totalCents) * (equalSplit ? 1n : BigInt(weights[i]));
          // |part - numerator / denominator| < 1, multiplied through by the denominator to stay in whole numbers.
          expect(magnitude(BigInt(part) * denominator - numerator) < magnitude(denominator)).toBe(true);
        });
      }),
      RUNS,
    );
  });
});

describe("centsToDecimalString", () => {
  it("round-trips through dollarsToCents", async () => {
    await fc.assert(
      fc.property(between(1_000_000_000_000), (cents) => {
        expect(dollarsToCents(centsToDecimalString(cents))).toBe(cents);
      }),
      RUNS,
    );
  });
});
