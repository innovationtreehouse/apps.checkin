import { describe, expect, it } from "vitest";
import { FaultText } from "@checkin/quickbooks";
import { RECON_KIND } from "../../lib/rules/reconciliation";
import { settlePayout, type PayoutAnswer } from "../../lib/rules/settlePayout";

const NOW = new Date(5_000);
const FIRST = new Date(1_000);
const NET = 100;
const STRAY = "app entry d9 may need voiding: its post lost the payout to another";
const CLOSED = "the closed-books note";

type Facts = Parameters<typeof settlePayout>[0];
const row = (over: Partial<Facts["current"]> = {}): Facts["current"] => ({ payoutNetCents: NET, qbNote: null, qbTransientFailures: 1, qbFirstFailedAt: null, ...over });
const settle = (answer: PayoutAnswer, over: Partial<Facts> = {}) =>
  settlePayout({ current: row(), answer, claimHeld: true, writeDate: "2099-01-01", closedNote: CLOSED, leaveForNextRun: false, now: NOW, ...over });

/** A deposit QuickBooks holds at another day and amount than the payout's. */
const deposit = { id: "d1", txnDate: "2099-01-02", totalCents: 90, depositToAccount: "bank" };
const created: PayoutAnswer = { kind: "created", id: "d1" };
const conflict: PayoutAnswer = { kind: "conflict", note: "deposit d1 is already held by payout 7" };
const failed: PayoutAnswer = { kind: "failed", error: "socket hang up", failure: "system" };

/** Every settled answer but a failure clears these. */
const cleared = { qbFaultText: null, qbFirstFailedAt: null, qbTransientFailures: 0, postClaimedAt: null };
const holding = { ...cleared, kind: null, resolution: "AUTO", reason: null, qbNote: null, depositId: "d1" };
const queued = { ...cleared, status: "OPEN", reason: null };

describe("settlePayout", () => {
  describe("when another post took the payout over", () => {
    it.each<[string, PayoutAnswer]>([
      ["own", { kind: "own", deposit }],
      ["found", { kind: "found", via: "key", deposit }],
      ["ambiguous", { kind: "ambiguous", ids: ["a", "b"] }],
      ["conflict", conflict],
      ["closed", { kind: "closed" }],
      ["needs-finance", { kind: "needs-finance" }],
      ["throttled", { kind: "throttled" }],
      ["failed", failed],
    ])("writes nothing for %s", (_, answer) => {
      expect(settle(answer, { claimHeld: false })).toEqual({ writes: "nothing", outcome: "waiting" });
    });

    it("only notes the deposit this post created, leaving the other post's claim", () => {
      const note = "app entry d1 may need voiding: its post lost the payout to another";
      expect(settle(created, { claimHeld: false })).toEqual({
        writes: "row and audit",
        outcome: "failed",
        action: "reconciliation.lost_claim",
        data: { qbNote: note },
        reason: note,
      });
      expect(settle(created, { claimHeld: false, current: row({ qbNote: STRAY }) })).toMatchObject({ data: { qbNote: `${STRAY}; ${note}` }, reason: note });
    });
  });

  describe("when the payout has its deposit", () => {
    it("posts a created deposit at the write's date and the payout's net", () => {
      expect(settle(created)).toEqual({
        writes: "row and audit",
        outcome: "posted",
        action: "reconciliation.posted",
        data: { ...holding, status: "POSTED", origin: "created", depositTxnDate: "2099-01-01", depositTotalCents: NET },
      });
      expect(settle(created, { writeDate: null })).toMatchObject({ data: { depositTxnDate: null } });
    });

    it("posts its own deposit found by lookup at the payout's net, not the deposit's total", () => {
      expect(settle({ kind: "own", deposit })).toEqual({
        writes: "row and audit",
        outcome: "posted",
        action: "reconciliation.posted",
        data: { ...holding, status: "POSTED", origin: "created", depositTxnDate: "2099-01-02", depositTotalCents: NET },
      });
    });

    it("posts a deposit found by key at the deposit's own total", () => {
      expect(settle({ kind: "found", via: "key", deposit })).toEqual({
        writes: "row and audit",
        outcome: "posted",
        action: "reconciliation.posted",
        data: { ...holding, status: "POSTED", origin: "created", depositTxnDate: "2099-01-02", depositTotalCents: 90 },
      });
    });

    it("matches a deposit found by amount", () => {
      expect(settle({ kind: "found", via: "amount", deposit })).toEqual({
        writes: "row and audit",
        outcome: "matched",
        action: "reconciliation.matched",
        data: { ...holding, status: "MATCHED", origin: "matched", depositTxnDate: "2099-01-02", depositTotalCents: 90 },
      });
    });

    it("drops a stray-entry warning about the linked deposit and keeps one about another", () => {
      expect(settle(created, { current: row({ qbNote: "app entry d1 may need voiding" }) })).toMatchObject({ data: { qbNote: null } });
      expect(settle(created, { current: row({ qbNote: STRAY }) })).toMatchObject({ data: { qbNote: STRAY } });
    });
  });

  describe("when finance decides", () => {
    it.each<[string, PayoutAnswer, string, string | null]>([
      ["ambiguous", { kind: "ambiguous", ids: ["a", "b"] }, RECON_KIND.AMBIGUOUS_DEPOSIT, null],
      ["conflict", conflict, RECON_KIND.AMBIGUOUS_DEPOSIT, "deposit d1 is already held by payout 7"],
      ["closed", { kind: "closed" }, RECON_KIND.NO_DEPOSIT, CLOSED],
      ["needs-finance", { kind: "needs-finance" }, RECON_KIND.NO_DEPOSIT, null],
    ])("queues %s", (_, answer, kind, note) => {
      expect(settle(answer, { current: row({ qbFirstFailedAt: FIRST }) })).toEqual({
        writes: "row and audit",
        outcome: "queued",
        action: "reconciliation.opened",
        data: { ...queued, kind, qbNote: note },
        reason: note ?? undefined,
      });
    });

    it("keeps a stray-entry warning beside a conflict's note, and audits only the new note", () => {
      expect(settle(conflict, { current: row({ qbNote: STRAY }) })).toMatchObject({
        data: { qbNote: `${STRAY}; deposit d1 is already held by payout 7` },
        reason: "deposit d1 is already held by payout 7",
      });
    });
  });

  describe("when the post is tried again later", () => {
    it("only lets go of a throttled payout", () => {
      expect(settle({ kind: "throttled" })).toEqual({ writes: "row", outcome: "throttled", data: { postClaimedAt: null } });
    });

    it("counts a failure left for the next run", () => {
      expect(settle(failed, { leaveForNextRun: true, current: row({ qbTransientFailures: 0 }) })).toEqual({
        writes: "row",
        outcome: "waiting",
        data: { postClaimedAt: null, qbTransientFailures: 1 },
      });
    });
  });

  describe("when the post failed", () => {
    it("sends it to finance, leaving the stored note and the transient count as they are", () => {
      expect(settle(failed, { current: row({ qbNote: STRAY }) })).toEqual({
        writes: "row and audit",
        outcome: "failed",
        action: "reconciliation.post_failed",
        data: { status: "OPEN", kind: RECON_KIND.POST_FAILED, reason: "socket hang up", qbFaultText: null, qbFirstFailedAt: NOW, postClaimedAt: null },
        reason: "socket hang up",
      });
    });

    it("keeps the time of the first failure", () => {
      expect(settle(failed, { current: row({ qbFirstFailedAt: FIRST }) })).toMatchObject({ data: { qbFirstFailedAt: FIRST } });
    });

    it("names a refusal by its codes and request id, and keeps the fault's words to their own column", () => {
      const refused: PayoutAnswer = { kind: "failed", error: "QuickBooks 400", failure: "bug", codes: ["2500", "610"], requestId: "r1", faultText: new FaultText("Invalid account") };
      expect(settle(refused)).toMatchObject({
        data: { reason: "QuickBooks refused: code 2500, 610 (request r1)", qbFaultText: "Invalid account" },
        reason: "QuickBooks 400",
      });
      expect(settle({ kind: "failed", error: "QuickBooks 400", failure: "bug", codes: [] })).toMatchObject({
        data: { reason: "QuickBooks refused: no fault code (request unknown)" },
      });
    });

    it("cuts a long error to 500 characters on the row", () => {
      const error = "x".repeat(600);
      expect(settle({ kind: "failed", error, failure: "bug" })).toMatchObject({ data: { reason: "x".repeat(500) }, reason: error });
    });
  });
});
