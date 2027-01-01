import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { PayoutReconciliationStatus } from "../../generated/prisma/enums";
import { manualMatch, ownLookup } from "../../lib/rules/financeMatch";
import { RECON_KIND, RECON_ORIGIN, type ReconKind } from "../../lib/rules/reconciliation";

// The fixed seed gives every run the same inputs.
const RUNS = { seed: 20261231, numRuns: 5000 };

const status = fc.constantFrom(...Object.values(PayoutReconciliationStatus));
const kind = fc.constantFrom<ReconKind | null>(null, ...Object.values(RECON_KIND));

describe("ownLookup, for any payout", () => {
  const input = fc.record({
    row: fc.record({ status, kind, qbCreateAttemptedAt: fc.constantFrom<Date | null>(null, new Date(1_000), new Date(2_000)) }),
    claimed: fc.boolean(),
  });

  it("refuses a payout held by a post with a 409", async () => {
    await fc.assert(
      fc.property(input, ({ row, claimed }) => {
        if (!claimed) return;
        expect(ownLookup(row, claimed)).toMatchObject({ kind: "refused", status: 409, message: "The payout is being posted; try again shortly" });
      }),
      RUNS,
    );
  });

  it("looks only for an open, attempted payout that has not drifted, from the row's stamp", async () => {
    await fc.assert(
      fc.property(input, ({ row, claimed }) => {
        const answer = ownLookup(row, claimed);
        if (answer.kind !== "look") return;
        expect(row.status).toBe(PayoutReconciliationStatus.OPEN);
        expect(row.kind).not.toBe(RECON_KIND.DRIFT);
        expect(row.qbCreateAttemptedAt).not.toBeNull();
        expect(answer.since).toEqual(row.qbCreateAttemptedAt);
      }),
      RUNS,
    );
  });

  it("is tried on inputs that reach every outcome", async () => {
    const outcomes = (await fc.sample(input, RUNS)).map(({ row, claimed }) => {
      const answer = ownLookup(row, claimed);
      return answer.kind === "refused" ? answer.message : answer.kind;
    });
    expect(new Set(outcomes)).toEqual(new Set(["The payout is being posted; try again shortly", "Already resolved", "not needed", "look"]));
  });
});

describe("manualMatch, for any payout and picked deposit", () => {
  type Input = Parameters<typeof manualMatch>[0];
  type MatchData = Extract<ReturnType<typeof manualMatch>, { kind: "matched" }>["data"];

  const TOTALS = [100, 90];

  const input: fc.Arbitrary<Input> = fc.record({
    deposit: fc.option(
      fc.record({
        id: fc.constantFrom("d1", "d2"),
        txnDate: fc.constantFrom("2099-01-01", "2099-01-02"),
        totalCents: fc.constantFrom(...TOTALS),
        depositToAccount: fc.constant("bank"),
      }),
      { nil: undefined },
    ),
    current: fc.option(fc.record({ status, kind, payoutNetCents: fc.constantFrom(...TOTALS) })),
    claimed: fc.boolean(),
    ownKey: fc.boolean(),
    reason: fc.constantFrom<string | null>(null, "", "bank fee"),
  });

  const checkEveryMatch = (check: (data: MatchData, given: Input) => void) =>
    fc.assert(
      fc.property(input, (given) => {
        const answer = manualMatch(given);
        if (answer.kind === "matched") check(answer.data, given);
      }),
      RUNS,
    );

  it("matches only a picked deposit to an open payout that no post holds", async () => {
    await checkEveryMatch((_data, { deposit, current, claimed }) => {
      expect(deposit).toBeDefined();
      expect(current?.status).toBe(PayoutReconciliationStatus.OPEN);
      expect(claimed).toBe(false);
    });
  });

  it("matches a deposit whose total differs from the payout's net only with a reason", async () => {
    await checkEveryMatch((_data, { deposit, current, reason }) => {
      if (deposit?.totalCents !== current?.payoutNetCents) expect(reason).toBeTruthy();
    });
  });

  it("saves the picked deposit's own id, date and total", async () => {
    await checkEveryMatch((data, { deposit }) => {
      expect(data.depositId).toBe(deposit?.id);
      expect(data.depositTxnDate).toBe(deposit?.txnDate);
      expect(data.depositTotalCents).toBe(deposit?.totalCents);
    });
  });

  it("saves the origin as created exactly when the deposit carries the payout's key", async () => {
    await checkEveryMatch((data, { ownKey }) => {
      expect(data.origin).toBe(ownKey ? RECON_ORIGIN.CREATED : RECON_ORIGIN.MATCHED);
    });
  });

  it("is tried on inputs that reach every outcome", async () => {
    const outcomes = (await fc.sample(input, RUNS)).map((given) => {
      const answer = manualMatch(given);
      if (answer.kind === "refused") return `refused with ${answer.status}`;
      const amounts = given.deposit?.totalCents === given.current?.payoutNetCents ? "equal amounts" : "another amount";
      return `${answer.data.origin}, ${amounts}`;
    });
    expect(new Set(outcomes)).toEqual(
      new Set([
        "refused with 422",
        "refused with 409",
        "refused with 400",
        "created, equal amounts",
        "created, another amount",
        "matched, equal amounts",
        "matched, another amount",
      ]),
    );
  });
});
