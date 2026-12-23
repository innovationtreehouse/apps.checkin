/** Which threshold changes are the Board's: raising a field past its policy value, or any change to a Board-only field. */
import { describe, it, expect } from "vitest";
import { DEFAULT_EXPENSE_SETTINGS, THRESHOLD_RULES, boardOnlyChanges } from "../../services/settingsService";
import { financeCeilingCents } from "../../lib/threshold-rules";

const current = { ...DEFAULT_EXPENSE_SETTINGS, capitalTotalThresholdCents: 500_000 };

describe("boardOnlyChanges", () => {
  it("lists a rule for every threshold", () => {
    const fields = Object.keys(DEFAULT_EXPENSE_SETTINGS).filter((k) => k !== "capitalReviewEnabled");
    expect(Object.keys(THRESHOLD_RULES).sort()).toEqual(fields.sort());
  });

  it("tightening a policy threshold, or loosening it back up to the policy value, is FINANCE's", () => {
    expect(boardOnlyChanges(current, { boardReviewTotalCents: 100_000 })).toEqual([]);
    expect(boardOnlyChanges({ ...current, boardReviewTotalCents: 100_000 }, { boardReviewTotalCents: 200_000 })).toEqual([]);
  });

  it("loosening a policy threshold past its policy value is the Board's", () => {
    expect(boardOnlyChanges(current, { boardReviewTotalCents: 200_001 })).toEqual(["boardReviewTotalCents"]);
  });

  it("FINANCE lowers the note limit or returns it to $50; only the Board raises it above $50", () => {
    expect(DEFAULT_EXPENSE_SETTINGS.noteInLieuLimitCents).toBe(5_000);
    expect(boardOnlyChanges(current, { noteInLieuLimitCents: 2_500 })).toEqual([]);
    expect(boardOnlyChanges({ ...current, noteInLieuLimitCents: 2_500 }, { noteInLieuLimitCents: 5_000 })).toEqual([]);
    expect(boardOnlyChanges(current, { noteInLieuLimitCents: 5_001 })).toEqual(["noteInLieuLimitCents"]);
    expect(financeCeilingCents("noteInLieuLimitCents", 2_500)).toBe(5_000);
  });

  it.each(["capitalTotalThresholdCents", "capitalLineItemThresholdCents"] as const)(
    "%s: raising it is the Board's; lowering it, to 0 included, is FINANCE's",
    (field) => {
      const at = { ...DEFAULT_EXPENSE_SETTINGS, [field]: 500_000 };
      expect(boardOnlyChanges(at, { [field]: 600_000 })).toEqual([field]);
      expect(boardOnlyChanges({ ...at, [field]: 0 }, { [field]: 10_000 })).toEqual([field]);
      expect(boardOnlyChanges(at, { [field]: 400_000 })).toEqual([]);
      expect(boardOnlyChanges(at, { [field]: 0 })).toEqual([]);
    },
  );

  it.each(["capitalTotalThresholdCents", "capitalLineItemThresholdCents"] as const)(
    "%s: setting it from unset is the Board's, since unset holds every expense at review",
    (field) => {
      expect(boardOnlyChanges({ ...DEFAULT_EXPENSE_SETTINGS, [field]: null }, { [field]: 0 })).toEqual([field]);
      expect(financeCeilingCents(field, null)).toBeNull();
    },
  );

  it("turning capital review off is the Board's; turning it on is FINANCE's", () => {
    const on = { ...DEFAULT_EXPENSE_SETTINGS, capitalReviewEnabled: true };
    expect(boardOnlyChanges(on, { capitalReviewEnabled: false })).toEqual(["capitalReviewEnabled"]);
    expect(boardOnlyChanges({ ...on, capitalReviewEnabled: false }, { capitalReviewEnabled: true })).toEqual([]);
    expect(boardOnlyChanges(on, { capitalReviewEnabled: true })).toEqual([]);
  });

  it("any change to an Everyday limit is the Board's, lowering included; resending the saved value is not a change", () => {
    expect(boardOnlyChanges(current, { everydayTotalLimitCents: 40_000, everydayItemLimitCents: 30_000 })).toEqual([
      "everydayTotalLimitCents",
      "everydayItemLimitCents",
    ]);
    expect(boardOnlyChanges(current, { everydayTotalLimitCents: 50_000, everydayItemLimitCents: 25_000 })).toEqual([]);
  });
});

describe("financeCeilingCents", () => {
  it("is the policy value, or the saved value when that is already higher", () => {
    expect(financeCeilingCents("boardReviewTotalCents", 100_000)).toBe(200_000);
    expect(financeCeilingCents("boardReviewTotalCents", 300_000)).toBe(300_000);
  });

  it("is the saved value for a capital threshold, which has no policy value", () => {
    expect(financeCeilingCents("capitalTotalThresholdCents", 500_000)).toBe(500_000);
    expect(financeCeilingCents("capitalLineItemThresholdCents", 0)).toBe(0);
  });

  it("is null for an Everyday limit, which is the Board's either way", () => {
    expect(financeCeilingCents("everydayTotalLimitCents", 50_000)).toBeNull();
  });

  it.each(Object.keys(THRESHOLD_RULES) as (keyof typeof THRESHOLD_RULES)[])("%s: setting it to the ceiling is FINANCE's", (field) => {
    const ceiling = financeCeilingCents(field, current[field]);
    if (ceiling !== null) expect(boardOnlyChanges(current, { [field]: ceiling })).toEqual([]);
  });
});

describe("QuickBooks settings", () => {
  it("leaves the posting wait warning to finance in either direction", () => {
    expect(boardOnlyChanges(DEFAULT_EXPENSE_SETTINGS, { qbWaitWarningDays: 30 })).toEqual([]);
    expect(boardOnlyChanges(DEFAULT_EXPENSE_SETTINGS, { qbWaitWarningDays: 2 })).toEqual([]);
  });

  it("leaves the match window to finance in either direction", () => {
    expect(boardOnlyChanges(DEFAULT_EXPENSE_SETTINGS, { qbMatchWindowDays: 14 })).toEqual([]);
    expect(boardOnlyChanges(DEFAULT_EXPENSE_SETTINGS, { qbMatchWindowDays: 3 })).toEqual([]);
  });

  it.each(["qbMaxCreatesPerRun", "qbMaxCreatesPerDay"] as const)("%s: lowering is finance's, raising the Board's", (field) => {
    expect(boardOnlyChanges(DEFAULT_EXPENSE_SETTINGS, { [field]: 5 })).toEqual([]);
    expect(boardOnlyChanges(DEFAULT_EXPENSE_SETTINGS, { [field]: 500 })).toEqual([field]);
  });
});
