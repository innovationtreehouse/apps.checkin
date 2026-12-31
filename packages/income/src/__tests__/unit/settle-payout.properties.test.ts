import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { settlePayout, type PayoutAnswer, type Settlement } from "../../lib/rules/settlePayout";

// The fixed seed gives every run the same inputs.
const RUNS = { seed: 20261231, numRuns: 5000 };

type Input = Parameters<typeof settlePayout>[0];

const FIRST = new Date(1_000);
const NOW = new Date(5_000);

const d1 = { id: "d1", txnDate: "2099-01-02", totalCents: 90, depositToAccount: "bank" };
const d2 = { ...d1, id: "d2", totalCents: 100 };
const ANSWERS: PayoutAnswer[] = [
  { kind: "created", id: "d1" },
  { kind: "created", id: "d2" },
  { kind: "own", deposit: d1 },
  { kind: "own", deposit: d2 },
  { kind: "found", via: "key", deposit: d1 },
  { kind: "found", via: "key", deposit: d2 },
  { kind: "found", via: "amount", deposit: d1 },
  { kind: "found", via: "amount", deposit: d2 },
  { kind: "ambiguous", ids: ["d1", "d2"] },
  { kind: "conflict", note: "deposit d1 is already held by payout 7" },
  { kind: "closed" },
  { kind: "needs-finance" },
  { kind: "throttled" },
  { kind: "failed", error: "socket hang up", failure: "system" },
  { kind: "failed", error: "QuickBooks 400", failure: "bug", codes: ["2500"], requestId: "r1" },
];

const input: fc.Arbitrary<Input> = fc.record({
  current: fc.record({
    payoutNetCents: fc.constantFrom(100, 90),
    qbNote: fc.constantFrom<string | null>(null, "the closed-books note", "app entry d1 may need voiding", "app entry d9 may need voiding"),
    qbTransientFailures: fc.nat({ max: 5 }),
    qbFirstFailedAt: fc.constantFrom<Date | null>(null, FIRST),
  }),
  claimHeld: fc.boolean(),
  answer: fc.constantFrom(...ANSWERS),
  writeDate: fc.constantFrom<string | null>(null, "2099-01-01"),
  closedNote: fc.constant("the closed-books note"),
  leaveForNextRun: fc.boolean(),
  now: fc.constant(NOW),
});

/** The id of the deposit an answer names as the payout's, if it names one. */
const depositIdIn = (answer: PayoutAnswer): string | undefined => {
  if (answer.kind === "created") return answer.id;
  return answer.kind === "own" || answer.kind === "found" ? answer.deposit.id : undefined;
};

const checkEvery = (check: (settled: Settlement, given: Input) => void) =>
  fc.assert(
    fc.property(input, (given) => {
      check(settlePayout(given), given);
    }),
    RUNS,
  );

describe("settlePayout, for any row, answer and flags", () => {
  it("without the claim, writes only a note naming the deposit this post created", async () => {
    await checkEvery((settled, { claimHeld, answer }) => {
      if (claimHeld || settled.writes === "nothing") return;
      expect(answer.kind).toBe("created");
      expect(Object.keys(settled.data)).toEqual(["qbNote"]);
      expect(settled.data.qbNote).toContain(`app entry ${depositIdIn(answer)} `);
    });
  });

  it("with the claim, writes a deposit id only for an answer that names a deposit, and it is that deposit's", async () => {
    await checkEvery((settled, { claimHeld, answer }) => {
      if (!claimHeld) return;
      const written = settled.writes === "nothing" ? undefined : settled.data.depositId;
      expect(written).toBe(depositIdIn(answer));
    });
  });

  it("with the claim, answers posted exactly for created, own or found by key, and matched exactly for found by amount", async () => {
    await checkEvery((settled, { claimHeld, answer }) => {
      if (!claimHeld) return;
      const byAmount = answer.kind === "found" && answer.via === "amount";
      const appsOwn = depositIdIn(answer) !== undefined && !byAmount;
      expect(settled.outcome === "posted").toBe(appsOwn);
      expect(settled.outcome === "matched").toBe(byAmount);
    });
  });

  it("releases the claim in every write that holds it, and never mentions it in one that doesn't", async () => {
    await checkEvery((settled, { claimHeld }) => {
      if (settled.writes === "nothing") return;
      if (claimHeld) expect(settled.data.postClaimedAt).toBeNull();
      else expect(settled.data).not.toHaveProperty("postClaimedAt");
    });
  });

  it("counts a failure left for the next run without auditing it", async () => {
    await checkEvery((settled, { claimHeld, answer, leaveForNextRun, current }) => {
      if (!claimHeld || answer.kind !== "failed" || !leaveForNextRun) return;
      expect(settled).toMatchObject({ writes: "row", data: { qbTransientFailures: current.qbTransientFailures + 1 } });
    });
  });

  it("keeps an existing first-failure time on any other failure", async () => {
    await checkEvery((settled, { claimHeld, answer, leaveForNextRun, current }) => {
      if (!claimHeld || answer.kind !== "failed" || leaveForNextRun || !current.qbFirstFailedAt) return;
      expect(settled).toMatchObject({ data: { qbFirstFailedAt: current.qbFirstFailedAt } });
    });
  });

  it("is tried on inputs that reach every outcome", async () => {
    const outcomes = (await fc.sample(input, RUNS)).map((given) => {
      const { writes, outcome } = settlePayout(given);
      const failedBefore = given.claimHeld && outcome === "failed" && given.current.qbFirstFailedAt ? " again" : "";
      return `${given.claimHeld ? "claim held" : "claim lost"}, ${writes}: ${outcome}${failedBefore}`;
    });
    expect(new Set(outcomes)).toEqual(
      new Set([
        "claim lost, nothing: waiting",
        "claim lost, row and audit: failed",
        "claim held, row and audit: posted",
        "claim held, row and audit: matched",
        "claim held, row and audit: queued",
        "claim held, row and audit: failed",
        "claim held, row and audit: failed again",
        "claim held, row: throttled",
        "claim held, row: waiting",
      ]),
    );
  });
});
