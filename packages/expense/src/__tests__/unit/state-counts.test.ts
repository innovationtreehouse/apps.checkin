import { describe, expect, it } from "vitest";
import { EXPENSE_STATES, tallyExpenseStates } from "../../services/stateCounts";

const row = (state: string, n: number) => ({ state, _count: { _all: n } });

describe("expense state tally", () => {
  it("lists every machine state, the QuickBooks states included", () => {
    expect(EXPENSE_STATES).toEqual(expect.arrayContaining(["pending", "qb_pending", "qb_on_hold", "qb_error", "qb_complete", "qb_skipped", "rejected"]));
  });

  it("shows a zero for every state when there are no expenses", () => {
    const out = tallyExpenseStates([]);
    expect(out.map((s) => s.state).filter((s) => s !== "awaiting_signoff")).toEqual(EXPENSE_STATES);
    expect(out.every((s) => s.count === 0)).toBe(true);
  });

  it("counts present states, labels them, and keeps absent ones at zero", () => {
    const out = tallyExpenseStates([row("qb_error", 2)]);
    expect(out.find((s) => s.state === "qb_error")).toEqual({ state: "qb_error", label: "QB Error", count: 2 });
    expect(out.find((s) => s.state === "qb_complete")?.count).toBe(0);
  });

  it("splits qb_pending into Awaiting sign-off, just before it, and Ready to post", () => {
    const out = tallyExpenseStates([row("qb_pending", 5)], 2);
    const at = out.findIndex((s) => s.state === "qb_pending");
    expect(out.slice(at - 1, at + 1)).toEqual([
      { state: "awaiting_signoff", label: "Awaiting sign-off", count: 2 },
      { state: "qb_pending", label: "Ready to post", count: 3 },
    ]);
  });

  it("labels a new expense and a rejected one in plain words", () => {
    const label = (state: string) => tallyExpenseStates([]).find((s) => s.state === state)?.label;
    expect(label("pending")).toBe("Processing");
    expect(label("rejected")).toBe("Rejected");
  });

  it("appends a stored state the machine does not define", () => {
    expect(tallyExpenseStates([row("legacy_state", 1)]).at(-1)).toEqual({ state: "legacy_state", label: "legacy_state", count: 1 });
  });
});
