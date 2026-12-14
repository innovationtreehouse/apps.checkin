import { describe, expect, it } from "vitest";
import { backlogGrowing, isAfter } from "../../services/mailCheckpoint";

const after = (priorBacklog: number | null, backlog: number | null) => ({ priorBacklog, backlog });

describe("backlogGrowing", () => {
  it("is true only on the second increase in a row: 50 → 80 → 120", () => {
    expect(backlogGrowing(after(50, 80), 120)).toBe(true);
  });

  it("is false for one burst that then drains: 0 → 300 → 203", () => {
    expect(backlogGrowing(after(null, 0), 300)).toBe(false);
    expect(backlogGrowing(after(0, 300), 203)).toBe(false);
  });

  it("is false for a level backlog, or with either earlier figure unknown", () => {
    expect(backlogGrowing(after(80, 80), 120)).toBe(false);
    expect(backlogGrowing(after(50, 80), 80)).toBe(false);
    expect(backlogGrowing(after(null, 80), 120)).toBe(false);
    expect(backlogGrowing(after(50, null), 120)).toBe(false);
  });
});

describe("isAfter", () => {
  it("compares history IDs as numbers past the safe integer range", () => {
    expect(isAfter("18446744073709551615", "18446744073709551614")).toBe(true);
    expect(isAfter("9", "10")).toBe(false);
  });
});
