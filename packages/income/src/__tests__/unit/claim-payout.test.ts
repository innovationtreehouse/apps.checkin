import { describe, expect, it } from "vitest";
import { claimPayout } from "../../lib/rules/claimPayout";
import { RECON_KIND } from "../../lib/rules/reconciliation";

const NOW = new Date(5_000);
const ATTEMPTED = new Date(1_000);
const FAILED = new Date(2_000);
const UPDATED = new Date(3_000);

type Facts = Parameters<typeof claimPayout>[0];
const row = (over: Partial<Facts["current"]> = {}): Facts["current"] => ({
  status: "WAITING",
  kind: null,
  payoutDate: "2099-01-02",
  qbCreateAttemptedAt: null,
  qbFirstFailedAt: null,
  updatedAt: UPDATED,
  ...over,
});
const mayCreate = { mayCreate: true, closedThrough: "2099-01-01" };
const matchOnly = { ...mayCreate, mayCreate: false };
const claim = (over: Partial<Facts> = {}) =>
  claimPayout({ current: row(), postable: true, claimed: false, sameDeposit: true, gate: mayCreate, now: NOW, ...over });

describe("claimPayout", () => {
  it.each<[string, Partial<Facts>]>([
    ["is not postable", { postable: false }],
    ["is held by another post", { claimed: true }],
    ["had its deposit changed", { sameDeposit: false }],
  ])("refuses a payout that %s", (_, over) => {
    expect(claim(over)).toEqual({ kind: "refused" });
  });

  describe("the attempt stamp", () => {
    it.each<[string, Partial<Facts>, Date | null]>([
      ["stamps a first attempt dated after the closed date", {}, NOW],
      ["leaves a payout dated on the closed date unstamped", { current: row({ payoutDate: "2099-01-01" }) }, null],
      ["leaves a payout dated before the closed date unstamped", { current: row({ payoutDate: "2098-12-31" }) }, null],
      ["leaves a payout that may only match unstamped", { gate: matchOnly }, null],
    ])("%s", (_, over, stamp) => {
      expect(claim(over)).toEqual({
        kind: "claimed",
        data: { postClaimedAt: NOW, qbCreateAttemptedAt: stamp, qbFirstFailedAt: null },
        attemptedBefore: null,
      });
    });

    it.each<[string, Facts["gate"]]>([
      ["may create", mayCreate],
      ["may only match", matchOnly],
    ])("keeps and hands on an earlier stamp when the post %s", (_, gate) => {
      expect(claim({ current: row({ qbCreateAttemptedAt: ATTEMPTED }), gate })).toEqual({
        kind: "claimed",
        data: { postClaimedAt: NOW, qbCreateAttemptedAt: ATTEMPTED, qbFirstFailedAt: null },
        attemptedBefore: ATTEMPTED,
      });
    });
  });

  describe("the first-failure time", () => {
    it.each<[string, Partial<Facts["current"]>, Date | null]>([
      ["keeps a failed payout's", { status: "OPEN", kind: RECON_KIND.POST_FAILED, qbFirstFailedAt: FAILED }, FAILED],
      ["takes a failed payout's last update when it has none", { status: "OPEN", kind: RECON_KIND.POST_FAILED }, UPDATED],
      ["keeps an over-cap payout's", { status: "OPEN", kind: RECON_KIND.OVER_CAP, qbFirstFailedAt: FAILED }, FAILED],
      ["takes an over-cap payout's last update when it has none", { status: "OPEN", kind: RECON_KIND.OVER_CAP }, UPDATED],
      ["clears a waiting payout's", { qbFirstFailedAt: FAILED }, null],
      ["clears an unmapped payout's", { status: "OPEN", kind: RECON_KIND.NEEDS_MAPPING, qbFirstFailedAt: FAILED }, null],
    ])("%s", (_, over, firstFailedAt) => {
      expect(claim({ current: row(over) })).toEqual({
        kind: "claimed",
        data: { postClaimedAt: NOW, qbCreateAttemptedAt: NOW, qbFirstFailedAt: firstFailedAt },
        attemptedBefore: null,
      });
    });
  });
});
