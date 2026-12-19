import { afterEach, describe, expect, it, vi } from "vitest";
import { computeFinancialReviewFlags } from "../../lib/receipt-flow";

const settings = { taxExempt: true, requireFinanceReviewWithTax: true, enforceReceiptAgeLimit: true, receiptAgeLimitDays: 90 };

describe("receipt age review", () => {
  afterEach(() => vi.useRealTimers());

  it("counts the age on the org's day, not the UTC day, on an evening west of UTC", () => {
    // 22:00 on 17 December in Chicago is already 18 December in UTC.
    vi.useFakeTimers({ now: new Date("2026-12-18T04:00:00Z") });
    const flags = computeFinancialReviewFlags(settings, 0, "2026-09-18", false, "2026-12-17");
    expect(flags).toMatchObject({ diffDays: 90, ageReview: false });
    expect(computeFinancialReviewFlags(settings, 0, "2026-09-17", false, "2026-12-17").ageReview).toBe(true);
  });
});
