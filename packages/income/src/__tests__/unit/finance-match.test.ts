import { describe, expect, it } from "vitest";
import { manualMatch, ownLookup } from "../../lib/rules/financeMatch";
import { RECON_KIND } from "../../lib/rules/reconciliation";

const ATTEMPTED = new Date(1_000);
const NET = 100;

describe("ownLookup", () => {
  type Row = Parameters<typeof ownLookup>[0];
  const row = (over: Partial<Row> = {}): Row => ({ status: "OPEN", kind: RECON_KIND.POST_FAILED, qbCreateAttemptedAt: ATTEMPTED, ...over });

  it.each<[string, Partial<Row>]>([
    ["attempted", {}],
    ["never attempted", { qbCreateAttemptedAt: null }],
  ])("refuses a claimed payout that was %s", (_, over) => {
    expect(ownLookup(row(over), true)).toEqual({ kind: "refused", status: 409, message: "The payout is being posted; try again shortly" });
  });

  it.each<[string, Partial<Row>]>([
    ["an open payout never attempted", { qbCreateAttemptedAt: null }],
    ["a settled payout never attempted", { status: "MATCHED", qbCreateAttemptedAt: null }],
    ["a drifted payout with an attempt", { kind: RECON_KIND.DRIFT }],
    ["a settled drifted payout with an attempt", { status: "RESOLVED", kind: RECON_KIND.DRIFT }],
  ])("needs no look for %s", (_, over) => {
    expect(ownLookup(row(over), false)).toEqual({ kind: "not needed" });
  });

  it("refuses an attempted payout that is not open", () => {
    expect(ownLookup(row({ status: "POSTED" }), false)).toEqual({ kind: "refused", status: 409, message: "Already resolved" });
  });

  it("looks from the attempt stamp for an attempted open payout", () => {
    expect(ownLookup(row(), false)).toEqual({ kind: "look", since: ATTEMPTED });
  });
});

describe("manualMatch", () => {
  type Facts = Parameters<typeof manualMatch>[0];
  const open: NonNullable<Facts["current"]> = { status: "OPEN", kind: RECON_KIND.NO_DEPOSIT, payoutNetCents: NET };
  const resolved: Facts["current"] = { ...open, status: "RESOLVED" };
  const deposit = { id: "d1", txnDate: "2099-01-02", totalCents: NET, depositToAccount: "bank" };
  const other = { ...deposit, totalCents: 90 };
  const match = (over: Partial<Facts> = {}) => manualMatch({ deposit, current: open, claimed: false, ownKey: false, reason: null, ...over });

  const notCandidate = { kind: "refused", status: 422, message: "Deposit is not an unclaimed candidate for this payout" };
  const alreadyResolved = { kind: "refused", status: 409, message: "Already resolved" };
  const reasonRequired = { kind: "refused", status: 400, message: "A reason is required when the deposit amount differs from the payout" };

  it.each<[string, Partial<Facts>, typeof notCandidate]>([
    ["a deposit that is no candidate", { deposit: undefined }, notCandidate],
    ["a deposit that is no candidate, before a missing payout", { deposit: undefined, current: null }, notCandidate],
    ["a deposit that is no candidate, before a resolved payout", { deposit: undefined, current: resolved }, notCandidate],
    ["a missing payout", { current: null }, alreadyResolved],
    ["a payout that is not open", { current: resolved }, alreadyResolved],
    ["a claimed payout", { claimed: true }, alreadyResolved],
    ["another amount with no reason", { deposit: other }, reasonRequired],
    ["a payout that is not open, before another amount with no reason", { deposit: other, current: resolved }, alreadyResolved],
  ])("refuses %s", (_, over, refusal) => {
    expect(match(over)).toEqual(refusal);
  });

  const saved = {
    status: "RESOLVED",
    kind: null,
    qbFaultText: null,
    qbFirstFailedAt: null,
    qbTransientFailures: 0,
    resolution: "MANUAL",
    origin: "matched",
    reason: null,
    qbNote: null,
    postClaimedAt: null,
    depositId: "d1",
    depositTxnDate: "2099-01-02",
    depositTotalCents: NET,
  };

  it.each<[string, Partial<Facts>, Partial<Record<keyof typeof saved, string | number>>]>([
    ["equal amounts with no reason", {}, {}],
    ["equal amounts with a reason", { reason: "checked" }, { reason: "checked" }],
    ["another amount with a reason, at the deposit's own total", { deposit: other, reason: "bank fee" }, { reason: "bank fee", depositTotalCents: 90 }],
    ["a deposit carrying the payout's key as created", { ownKey: true }, { origin: "created" }],
    ["an unpaid payout, keeping its kind", { current: { ...open, kind: RECON_KIND.PAYOUT_NOT_PAID } }, { kind: "PAYOUT_NOT_PAID" }],
    ["a drifted payout, clearing its kind", { current: { ...open, kind: RECON_KIND.DRIFT } }, {}],
  ])("saves %s", (_, over, changed) => {
    expect(match(over)).toEqual({ kind: "matched", data: { ...saved, ...changed } });
  });
});
