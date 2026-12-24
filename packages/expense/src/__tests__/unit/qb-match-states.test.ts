/** Which QuickBooks match states each question is true for — no database. */
import { describe, it, expect } from "vitest";
import { qbStatesWhere } from "../../lib/qb-match-states";

describe("qbStatesWhere", () => {
  it.each([
    ["runPosts", ["UNMATCHED", "POST_FAILED", "NOT_TEST_DATA", "TEST_DATA_REFUSED"]],
    ["waitingToPost", ["UNMATCHED", "POSTING", "POST_FAILED"]],
    ["financeQueue", ["NEEDS_FINANCE", "UNBOOKED", "AMBIGUOUS"]],
    ["mayMatch", ["UNMATCHED", "POST_FAILED", "NEEDS_FINANCE", "UNBOOKED", "AMBIGUOUS"]],
    ["maySkip", ["NEEDS_FINANCE", "UNBOOKED", "AMBIGUOUS"]],
    ["mayRetry", ["POST_FAILED", "NEEDS_FINANCE"]],
    ["accountFixable", ["POST_FAILED", "NEEDS_FINANCE", "UNBOOKED", "AMBIGUOUS"]],
    ["inQuickBooks", ["POSTING", "CREATED", "MATCHED"]],
    ["booked", ["CREATED", "MATCHED"]],
  ] as const)("%s", (rule, states) => {
    expect(qbStatesWhere(rule)).toEqual(states);
  });

  it("never posts, matches, skips or retries an expense that is in QuickBooks", () => {
    const acted = (["runPosts", "mayMatch", "maySkip", "mayRetry", "accountFixable"] as const).flatMap(qbStatesWhere);
    expect(qbStatesWhere("inQuickBooks").filter((s) => acted.includes(s))).toEqual([]);
  });
});
