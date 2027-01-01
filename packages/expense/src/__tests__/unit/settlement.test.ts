import { describe, expect, it } from "vitest";
import { alreadyClaimedNote, settlement, type PostResult } from "../../lib/rules/settlement";

type Facts = Parameters<typeof settlement>[1];
const settle = (result: PostResult, over: Partial<Facts> = {}) => settlement(result, { date: "2099-01-02", afterSwitchOn: true, closeRead: true, ...over });

const entry = { Id: "10", TxnDate: "2099-01-03", TotalAmt: 1 };
const failure = { error: "socket hang up", failure: "system" } as const;

describe("settlement", () => {
  describe("when the key lookup settles the expense", () => {
    it("links the app's own entry and says it was already booked", () => {
      expect(settle({ kind: "lookup", own: { kind: "own", entry } })).toEqual({ step: "link", entryId: "10", note: "the app had already booked this expense" });
    });

    it("fails with the lookup's failure and its own note", () => {
      expect(settle({ kind: "lookup", own: { kind: "failed", failure, note: "the read failed" } })).toEqual({ step: "fail", failure, note: "the read failed" });
    });

    it.each(["held", "unsure"] as const)("sends a %s entry to finance with the lookup's note", (kind) => {
      expect(settle({ kind: "lookup", own: { kind, note: "why" } })).toEqual({ step: "settle", outcome: "needs_finance", state: "NEEDS_FINANCE", note: "why" });
    });
  });

  it.each<[string, PostResult]>([
    ["created", { kind: "created", id: "10" }],
    ["found by key", { kind: "found", id: "10", via: "key", txnDate: "2099-01-03" }],
  ])("links an entry %s with no note", (_, result) => {
    expect(settle(result)).toEqual({ step: "link", entryId: "10" });
  });

  it("matches an entry found by amount at the entry's own date", () => {
    expect(settle({ kind: "found", id: "10", via: "amount", txnDate: "2099-01-03" })).toEqual({ step: "match", entryId: "10", txnDate: "2099-01-03" });
  });

  it("queues an ambiguous match with its candidates", () => {
    expect(settle({ kind: "ambiguous", ids: ["a", "b"] })).toEqual({ step: "settle", outcome: "queued", state: "AMBIGUOUS", note: "candidates: a, b" });
  });

  describe("when the books are closed on the expense's date", () => {
    const unbooked = { step: "settle", outcome: "queued", state: "UNBOOKED", note: "dated 2099-01-02, on or before the books closing date" };

    it("queues an expense submitted after switch-on and flags it", () => {
      expect(settle({ kind: "closed" })).toEqual({ ...unbooked, flag: "submitted after QuickBooks posting switched on, but dated 2099-01-02, in closed books" });
    });

    it("queues an expense submitted before switch-on with no flag", () => {
      expect(settle({ kind: "closed" }, { afterSwitchOn: false })).toEqual(unbooked);
    });
  });

  describe("when the post may not create the entry", () => {
    it("queues the expense with no note once the closing date is read", () => {
      expect(settle({ kind: "needs-finance" })).toEqual({ step: "settle", outcome: "queued", state: "UNBOOKED" });
    });

    it("releases the claim while the closing date is unread", () => {
      expect(settle({ kind: "needs-finance" }, { closeRead: false })).toEqual({ step: "release" });
    });
  });

  it("fails with the result itself and no note of its own", () => {
    const failed: PostResult = { kind: "failed", ...failure, codes: ["610"], requestId: "r1" };
    expect(settle(failed)).toEqual({ step: "fail", failure: failed });
  });
});

describe("alreadyClaimedNote", () => {
  it("names the entry by type and id", () => {
    expect(alreadyClaimedNote("Bill", "10")).toBe("QuickBooks Bill 10 is already claimed by another expense or line");
  });
});
