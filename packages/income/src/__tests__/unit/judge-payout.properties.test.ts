import type { MatchResult } from "@checkin/quickbooks";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { PayoutReconciliation } from "../../generated/prisma/client";
import { PayoutReconciliationStatus } from "../../generated/prisma/enums";
import { RECON_KIND, awaitsDeposit, judgePayout, type PayoutChange, type PayoutFact, type ReconKind } from "../../lib/rules/reconciliation";

// The fixed seed gives every run the same inputs.
const RUNS = { seed: 20261231, numRuns: 5000 };

type Input = Parameters<typeof judgePayout>[0];

const LONG_AGO = new Date(0);
const NETS = [100, 90];

const BASE_ROW: PayoutReconciliation = {
  id: 1,
  orgId: "o",
  source: "shopify",
  payoutGid: "g1",
  payoutDate: "2099-01-01",
  payoutNetCents: 100,
  status: PayoutReconciliationStatus.WAITING,
  kind: null,
  resolution: null,
  origin: null,
  depositId: null,
  depositTxnDate: null,
  depositTotalCents: null,
  reason: null,
  resolvedByUserId: null,
  resolvedAt: null,
  createdAt: LONG_AGO,
  updatedAt: LONG_AGO,
  postClaimedAt: null,
  qbCreateAttemptedAt: null,
  qbTransientFailures: 0,
  qbFirstFailedAt: null,
  qbFaultText: null,
  qbNote: null,
  expected: null,
};

// A claim from long ago has gone stale, so no post holds any of these rows.
const row: fc.Arbitrary<PayoutReconciliation> = fc
  .record({
    status: fc.constantFrom(PayoutReconciliationStatus.WAITING, PayoutReconciliationStatus.OPEN),
    kind: fc.constantFrom<ReconKind | null>(null, ...Object.values(RECON_KIND)),
    payoutNetCents: fc.constantFrom(...NETS),
    qbCreateAttemptedAt: fc.constantFrom<Date | null>(null, LONG_AGO),
    postClaimedAt: fc.constantFrom<Date | null>(null, LONG_AGO),
    qbNote: fc.constantFrom<string | null>(null, "app entry d1 may need voiding", "app entry d9 may need voiding"),
  })
  .map((over) => ({ ...BASE_ROW, ...over }))
  .filter(awaitsDeposit);

const entry = (id: string) => ({ id, date: "2099-01-02", amountCents: 100 });
const MATCHES: MatchResult[] = [
  { kind: "found", entry: entry("d1"), via: "key" },
  { kind: "found", entry: entry("d2"), via: "key" },
  { kind: "found", entry: entry("d1"), via: "amount" },
  { kind: "found", entry: entry("d2"), via: "amount" },
  { kind: "ambiguous", ids: ["d1", "d2"] },
  { kind: "not-found" },
  { kind: "not-found" },
  { kind: "not-found" },
];

const input: fc.Arbitrary<Input> = fc
  .record({
    netCents: fc.constantFrom(...NETS),
    source: fc.constantFrom<PayoutFact["source"]>("api", "hand_loaded", null),
    row: fc.option(row, { nil: undefined }),
    // Null stands for transactions that don't sum to the net, which are never matched.
    match: fc.constantFrom<MatchResult | null>(null, ...MATCHES),
    windowElapsed: fc.boolean(),
    seenAfterOn: fc.boolean(),
  })
  .map(({ netCents, source, ...rest }) => ({
    ...rest,
    fact: { depositSource: "shopify", payoutGid: "g1", payoutDate: "2099-01-01", netCents, sumMismatch: rest.match === null, source },
  }));

const LINKED: PayoutChange["action"][] = ["reconciliation.posted", "reconciliation.matched"];
const foundIn = (match: MatchResult | null) => (match?.kind === "found" ? match : undefined);

const checkEveryLink = (check: (change: PayoutChange, given: Input) => void) =>
  fc.assert(
    fc.property(input, (given) => {
      const change = judgePayout(given);
      if (change && LINKED.includes(change.action)) check(change, given);
    }),
    RUNS,
  );

describe("judgePayout, for any payout that awaits a deposit", () => {
  it("links a payout only to the deposit its match found", async () => {
    await checkEveryLink((change, { match }) => {
      const found = foundIn(match);
      expect(found).toBeDefined();
      expect(change.data.depositId).toBe(found?.entry.id);
    });
  });

  it("answers posted only for a match by key, and matched only for a match by amount", async () => {
    await checkEveryLink((change, { match }) => {
      expect(foundIn(match)?.via).toBe(change.action === "reconciliation.posted" ? "key" : "amount");
    });
  });

  it("never links an attempted payout by amount", async () => {
    await checkEveryLink((_change, { match, row: judged }) => {
      if (judged?.qbCreateAttemptedAt) expect(foundIn(match)?.via).toBe("key");
    });
  });

  it("is tried on inputs that reach every outcome", async () => {
    const outcomes = (await fc.sample(input, RUNS)).flatMap((given) => {
      const answer: string = judgePayout(given)?.action ?? "no change";
      const attempted = given.row?.qbCreateAttemptedAt;
      const via = foundIn(given.match)?.via;
      return attempted && via ? [answer, `attempted, found by ${via}: ${answer}`] : [answer];
    });
    expect(new Set(outcomes)).toEqual(
      new Set([
        "reconciliation.posted",
        "reconciliation.matched",
        "reconciliation.opened",
        "reconciliation.waiting",
        "reconciliation.needs_mapping",
        "no change",
        "attempted, found by key: reconciliation.posted",
        "attempted, found by amount: reconciliation.opened",
        "attempted, found by amount: no change",
      ]),
    );
  });
});
