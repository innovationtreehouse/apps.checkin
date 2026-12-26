import { describe, expect, it } from "vitest";
import type { MatchResult } from "@checkin/quickbooks";
import type { PayoutReconciliation } from "../../generated/prisma/client";
import {
  ATTEMPTED_MATCH_NOTE,
  ATTEMPTED_NET_NOTE,
  RECON_KIND,
  awaitsDeposit,
  judgePayout,
  type PayoutFact,
} from "../../lib/rules/reconciliation";

const fact: PayoutFact = { depositSource: "shopify", payoutGid: "g1", payoutDate: "2099-01-01", netCents: 100, sumMismatch: false, source: "api" };
const row = (over: Partial<PayoutReconciliation> = {}): PayoutReconciliation => ({
  id: 1,
  orgId: "o",
  source: "shopify",
  payoutGid: "g1",
  payoutDate: "2099-01-01",
  payoutNetCents: 100,
  status: "WAITING",
  kind: null,
  resolution: null,
  origin: null,
  depositId: null,
  depositTxnDate: null,
  depositTotalCents: null,
  reason: null,
  resolvedByUserId: null,
  resolvedAt: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  postClaimedAt: null,
  qbCreateAttemptedAt: null,
  qbTransientFailures: 0,
  qbFirstFailedAt: null,
  qbFaultText: null,
  qbNote: null,
  expected: null,
  ...over,
});
const openRow = (kind: string, over: Partial<PayoutReconciliation> = {}) => row({ status: "OPEN", kind, ...over });
const attemptedAt = new Date(1);

const deposit = { id: "d1", txnDate: "2099-01-02", totalCents: 100, depositToAccount: "1" };
const byAmount = { match: { kind: "found", id: "d1", via: "amount" }, matched: deposit } as const;
const byKey = { match: { kind: "found", id: "d1", via: "key" }, matched: deposit } as const;
const ambiguous: { match: MatchResult } = { match: { kind: "ambiguous", ids: ["a", "b"] } };
const badSum = { fact: { ...fact, sumMismatch: true }, match: null };
const newNet = { ...fact, netCents: 90 };

const judge = (over: Partial<Parameters<typeof judgePayout>[0]> = {}) =>
  judgePayout({ fact, row: undefined, match: { kind: "not-found" }, matched: undefined, windowElapsed: false, seenAfterOn: false, ...over });

describe("awaitsDeposit", () => {
  it("holds for a waiting row and an open one, except a drifted row", () => {
    expect(awaitsDeposit(row())).toBe(true);
    expect(awaitsDeposit(openRow(RECON_KIND.NO_DEPOSIT))).toBe(true);
    expect(awaitsDeposit(openRow(RECON_KIND.DRIFT))).toBe(false);
    for (const status of ["MATCHED", "POSTED", "RESOLVED"] as const) expect(awaitsDeposit(row({ status }))).toBe(false);
  });
});

describe("judgePayout", () => {
  describe("when a deposit is found", () => {
    it("links a hand-booked deposit and clears what the row held about posting", () => {
      expect(judge({ ...byAmount, row: openRow(RECON_KIND.POST_FAILED) })).toEqual({
        action: "reconciliation.matched",
        data: {
          status: "MATCHED",
          kind: null,
          resolution: "AUTO",
          origin: "matched",
          depositId: "d1",
          depositTxnDate: "2099-01-02",
          depositTotalCents: 100,
          payoutNetCents: 100,
          postClaimedAt: null,
          reason: null,
          qbFaultText: null,
          qbFirstFailedAt: null,
          qbTransientFailures: 0,
          qbNote: null,
        },
        counts: "matched",
      });
    });

    it("records a deposit carrying the payout's key as created, even on an attempted payout", () => {
      const posted = { action: "reconciliation.posted", data: { status: "POSTED", origin: "created", depositId: "d1" }, counts: "matched" };
      expect(judge(byKey)).toMatchObject(posted);
      expect(judge({ ...byKey, row: row({ qbCreateAttemptedAt: attemptedAt }) })).toMatchObject(posted);
    });

    it("keeps a warning about a different stray entry and drops one about the linked deposit", () => {
      const other = "app entry d9 may need voiding";
      expect(judge({ ...byAmount, row: row({ qbNote: other }) })?.data.qbNote).toBe(other);
      expect(judge({ ...byAmount, row: row({ qbNote: "app entry d1 may need voiding" }) })?.data.qbNote).toBeNull();
    });

    it("throws when the matched deposit is not in the read", () => {
      expect(() => judge({ ...byAmount, matched: undefined })).toThrow("matched deposit d1 is not in the read");
    });
  });

  describe("when a deposit fits an attempted payout by amount", () => {
    const attempted = { qbCreateAttemptedAt: attemptedAt };

    it("leaves a waiting row alone inside its window", () => {
      expect(judge({ ...byAmount, row: row(attempted) })).toBeNull();
    });

    it("sends it to finance after the window", () => {
      expect(judge({ ...byAmount, row: row(attempted), windowElapsed: true })).toEqual({
        action: "reconciliation.opened",
        data: { status: "OPEN", kind: RECON_KIND.AMBIGUOUS_DEPOSIT, qbFaultText: null, qbFirstFailedAt: null, payoutNetCents: 100, qbNote: ATTEMPTED_MATCH_NOTE },
        reason: ATTEMPTED_MATCH_NOTE,
        counts: "opened",
      });
    });

    it("moves an open row to ambiguous without counting it again, and then leaves it", () => {
      const change = judge({ ...byAmount, row: openRow(RECON_KIND.POST_FAILED, attempted) });
      expect(change).toMatchObject({ action: "reconciliation.opened", data: { kind: RECON_KIND.AMBIGUOUS_DEPOSIT } });
      expect(change?.counts).toBeUndefined();
      expect(judge({ ...byAmount, row: openRow(RECON_KIND.AMBIGUOUS_DEPOSIT, attempted), windowElapsed: true })).toBeNull();
    });
  });

  describe("rows a missing deposit does not move", () => {
    it.each([RECON_KIND.POST_FAILED, RECON_KIND.OVER_CAP])("leaves %s parked", (kind) => {
      expect(judge({ row: openRow(kind), fact: newNet, windowElapsed: true })).toBeNull();
    });

    it("leaves an attempted ambiguous payout with finance", () => {
      expect(judge({ row: openRow(RECON_KIND.AMBIGUOUS_DEPOSIT, { qbCreateAttemptedAt: attemptedAt }), fact: newNet, windowElapsed: true })).toBeNull();
    });

    it("only tracks the net of a payout held for mapping", () => {
      const held = openRow(RECON_KIND.NEEDS_MAPPING);
      expect(judge({ row: held, windowElapsed: true })).toBeNull();
      expect(judge({ row: held, fact: newNet, windowElapsed: true })).toEqual({
        action: "reconciliation.needs_mapping",
        data: { payoutNetCents: 90 },
        reason: "payout_amount",
      });
    });
  });

  describe("inside the window", () => {
    it("starts a new payout waiting", () => {
      expect(judge()).toEqual({ action: "reconciliation.waiting", data: {} });
    });

    it("tracks a waiting payout's net, and does nothing while it is unchanged", () => {
      expect(judge({ row: row() })).toBeNull();
      expect(judge({ row: row(), fact: newNet })).toEqual({ action: "reconciliation.waiting", data: { payoutNetCents: 90 }, reason: "payout_amount" });
    });

    it("sends an attempted payout to finance when its net changes", () => {
      expect(judge({ row: row({ qbCreateAttemptedAt: attemptedAt }), fact: newNet })).toEqual({
        action: "reconciliation.opened",
        data: { status: "OPEN", kind: RECON_KIND.AMBIGUOUS_DEPOSIT, qbFaultText: null, payoutNetCents: 90, qbNote: ATTEMPTED_NET_NOTE },
        reason: ATTEMPTED_NET_NOTE,
        counts: "opened",
      });
    });

    it.each([RECON_KIND.TXN_SUM_MISMATCH, RECON_KIND.HAND_LOADED, RECON_KIND.PAYOUT_NOT_PAID])("puts a cleared %s back to waiting unless it was attempted", (kind) => {
      expect(judge({ row: openRow(kind) })).toEqual({
        action: "reconciliation.waiting",
        data: { status: "WAITING", kind: null, qbFaultText: null, payoutNetCents: 100 },
        reason: `${kind} cleared`,
      });
      expect(judge({ row: openRow(kind, { qbCreateAttemptedAt: attemptedAt }) })).toBeNull();
    });

    it("leaves other open kinds with finance", () => {
      expect(judge({ row: openRow(RECON_KIND.NO_DEPOSIT) })).toBeNull();
    });
  });

  describe("opening a payout for finance", () => {
    it.each([
      ["its transactions miss its net", badSum, RECON_KIND.TXN_SUM_MISMATCH],
      ["several deposits fit", ambiguous, RECON_KIND.AMBIGUOUS_DEPOSIT],
      ["it was hand-loaded and seen after switch-on", { fact: { ...fact, source: "hand_loaded" as const }, seenAfterOn: true }, RECON_KIND.HAND_LOADED],
      ["its window ran out", { windowElapsed: true }, RECON_KIND.NO_DEPOSIT],
    ])("opens it when %s", (_, input, kind) => {
      expect(judge(input)).toEqual({ action: "reconciliation.opened", data: { status: "OPEN", kind, payoutNetCents: 100 }, counts: "opened" });
      expect(judge({ ...input, row: row() })).toEqual({
        action: "reconciliation.opened",
        data: { status: "OPEN", kind, payoutNetCents: 100, postClaimedAt: null },
        counts: "opened",
      });
    });

    it("lets a hand-loaded payout seen before switch-on wait", () => {
      expect(judge({ fact: { ...fact, source: "hand_loaded" } })).toMatchObject({ action: "reconciliation.waiting" });
    });

    it("rewrites an open row only when its kind or net changed, without counting it again", () => {
      const missing = openRow(RECON_KIND.NO_DEPOSIT);
      expect(judge({ row: missing, windowElapsed: true })).toBeNull();
      for (const change of [judge({ row: missing, fact: newNet, windowElapsed: true }), judge({ row: missing, ...ambiguous })]) {
        expect(change?.action).toBe("reconciliation.opened");
        expect(change?.counts).toBeUndefined();
      }
    });
  });
});
