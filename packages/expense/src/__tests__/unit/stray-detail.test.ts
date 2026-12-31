import { describe, expect, it } from "vitest";
import { strayDetail } from "../../lib/rules/strayDetail";

type Current = Parameters<typeof strayDetail>[0];
const expense = (over: Partial<Current> = {}): Current => ({ qbMatchState: "UNMATCHED", qbTxnEntity: null, qbTxnId: null, ...over });

const VOID_OR_LINK = "QuickBooks Purchase 10 carries this expense's key but is not linked to it; void it or link it";
const VOID_OR_LEAVE = "QuickBooks Purchase 10 carries this expense's key but is not linked to it; void it, or leave it if it is the real entry";

describe("strayDetail", () => {
  it.each<[string, Current, string | null]>([
    ["mid-post", expense({ qbMatchState: "POSTING" }), null],
    ["holding this entry", expense({ qbMatchState: "CREATED", qbTxnEntity: "Purchase", qbTxnId: "10" }), null],
    ["holding a Bill with the same id", expense({ qbMatchState: "CREATED", qbTxnEntity: "Bill", qbTxnId: "10" }), VOID_OR_LINK],
    ["holding another Purchase", expense({ qbMatchState: "MATCHED", qbTxnEntity: "Purchase", qbTxnId: "11" }), VOID_OR_LINK],
    ["skipped", expense({ qbMatchState: "SKIPPED" }), VOID_OR_LEAVE],
    ["not posted", expense(), VOID_OR_LINK],
    ["waiting for finance", expense({ qbMatchState: "NEEDS_FINANCE" }), VOID_OR_LINK],
  ])("an expense %s", (_, current, detail) => {
    expect(strayDetail(current, "Purchase", "10")).toBe(detail);
  });

  it("names a Bill as a Bill", () => {
    expect(strayDetail(expense(), "Bill", "12")).toBe("QuickBooks Bill 12 carries this expense's key but is not linked to it; void it or link it");
  });
});
