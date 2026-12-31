import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { PayoutReconciliationStatus } from "../../generated/prisma/enums";
import { claimPayout, type PayoutClaim } from "../../lib/rules/claimPayout";
import { RECON_KIND, type ReconKind } from "../../lib/rules/reconciliation";

// The fixed seed gives every run the same inputs.
const RUNS = { seed: 20261231, numRuns: 5000 };

type Input = Parameters<typeof claimPayout>[0];
type Claimed = Extract<PayoutClaim, { kind: "claimed" }>;

const ATTEMPTED = new Date(1_000);
const FAILED = new Date(2_000);
const UPDATED = new Date(3_000);
const NOW = new Date(5_000);
const DAYS = ["2098-12-31", "2099-01-01", "2099-01-02"];

const input: fc.Arbitrary<Input> = fc.record({
  current: fc.record({
    status: fc.constantFrom(...Object.values(PayoutReconciliationStatus)),
    kind: fc.constantFrom<ReconKind | null>(null, ...Object.values(RECON_KIND)),
    payoutDate: fc.constantFrom(...DAYS),
    qbCreateAttemptedAt: fc.constantFrom<Date | null>(null, ATTEMPTED),
    qbFirstFailedAt: fc.constantFrom<Date | null>(null, FAILED),
    updatedAt: fc.constant(UPDATED),
  }),
  postable: fc.boolean(),
  claimed: fc.boolean(),
  sameDeposit: fc.boolean(),
  gate: fc.record({ mayCreate: fc.boolean(), closedThrough: fc.constantFrom(...DAYS) }),
  now: fc.constant(NOW),
});

const checkEveryClaim = (check: (claim: Claimed, given: Input) => void) =>
  fc.assert(
    fc.property(input, (given) => {
      const claim = claimPayout(given);
      if (claim.kind === "claimed") check(claim, given);
    }),
    RUNS,
  );

describe("claimPayout, for any payout and gate", () => {
  it("claims exactly a postable payout that no other post holds and whose deposit is unchanged", async () => {
    await fc.assert(
      fc.property(input, (given) => {
        const free = given.postable && !given.claimed && given.sameDeposit;
        expect(claimPayout(given).kind).toBe(free ? "claimed" : "refused");
      }),
      RUNS,
    );
  });

  it("never replaces an attempt stamp", async () => {
    await checkEveryClaim(({ data }, { current }) => {
      if (current.qbCreateAttemptedAt) expect(data.qbCreateAttemptedAt).toEqual(current.qbCreateAttemptedAt);
    });
  });

  it("sets a new attempt stamp only when the gate may create and the payout is dated after the closed date", async () => {
    await checkEveryClaim(({ data }, { current, gate, now }) => {
      if (current.qbCreateAttemptedAt || !data.qbCreateAttemptedAt) return;
      expect(data.qbCreateAttemptedAt).toEqual(now);
      expect(gate.mayCreate).toBe(true);
      expect(DAYS.indexOf(current.payoutDate)).toBeGreaterThan(DAYS.indexOf(gate.closedThrough));
    });
  });

  it("hands on the attempt stamp the row had before", async () => {
    await checkEveryClaim(({ attemptedBefore }, { current }) => {
      expect(attemptedBefore).toEqual(current.qbCreateAttemptedAt);
    });
  });

  it("is tried on inputs that reach every outcome", async () => {
    const outcomes = (await fc.sample(input, RUNS)).map((given) => {
      const claim = claimPayout(given);
      if (claim.kind === "refused") return "refused";
      if (given.current.qbCreateAttemptedAt) return `claimed, attempted before, ${given.gate.mayCreate ? "may create" : "may only match"}`;
      return claim.data.qbCreateAttemptedAt ? "claimed, first attempt" : "claimed, no attempt";
    });
    expect(new Set(outcomes)).toEqual(
      new Set([
        "refused",
        "claimed, attempted before, may create",
        "claimed, attempted before, may only match",
        "claimed, first attempt",
        "claimed, no attempt",
      ]),
    );
  });
});
