import { describe, expect, it } from "vitest";
import { STATE_COLORS, STATE_LABELS } from "../../lib/expense-constants";
import { EXPENSE_STATES } from "../../workflows/expense.machine";

describe("expense state labels and colors", () => {
  it.each(EXPENSE_STATES)("%s has a label and a color", (state) => {
    expect(STATE_LABELS[state]).toBeTruthy();
    expect(STATE_COLORS[state]).toBeTruthy();
  });

  it("names no state the machine does not define", () => {
    expect(Object.keys(STATE_LABELS).sort()).toEqual([...EXPENSE_STATES].sort());
    expect(Object.keys(STATE_COLORS).sort()).toEqual([...EXPENSE_STATES].sort());
  });
});
