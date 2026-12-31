/** Which QuickBooks match states of a gift of goods each rule holds for — no database. */
import { describe, it, expect } from "vitest";
import { inKindStatesWhere } from "../../lib/in-kind-match-states";

describe("inKindStatesWhere", () => {
  it.each([
    ["drainPosts", ["NEEDS_ACCOUNT", "POST_FAILED"]],
    ["heldForFinance", ["UNBOOKED", "NEEDS_FINANCE", "NEEDS_ACCOUNT", "POST_FAILED"]],
    ["mayMatchOrSkip", ["UNBOOKED", "NEEDS_FINANCE", "NEEDS_ACCOUNT", "POST_FAILED", "DRIFT"]],
    ["sideBooked", ["MATCHED", "CREATED"]],
    ["accountsSettled", ["MATCHED", "CREATED", "POSTING", "DISMISSED"]],
    ["driftChecked", ["MATCHED", "CREATED"]],
  ] as const)("%s", (rule, states) => {
    expect(inKindStatesWhere(rule)).toEqual(states);
  });
});
