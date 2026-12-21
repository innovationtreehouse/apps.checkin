import { describe, expect, it } from "vitest";
import { lineRoundingAgrees, receiptMath } from "./index";

describe("lineRoundingAgrees", () => {
  it("accepts a rounded unit price: 3 × $3.33 printed as $10.00", () => {
    expect(lineRoundingAgrees(1000, 3, 333)).toBe(true);
  });

  it("accepts a truncated unit price: 3 × $4.989 printed as $4.99 each, $14.96", () => {
    expect(lineRoundingAgrees(1496, 3, 499)).toBe(true);
  });

  it("accepts a rounded or truncated total for a fractional quantity: 0.37 × $4.99 = 184.63¢", () => {
    expect(lineRoundingAgrees(185, 0.37, 499)).toBe(true);
    expect(lineRoundingAgrees(184, 0.37, 499)).toBe(true);
    expect(lineRoundingAgrees(183, 0.37, 499)).toBe(false);
    expect(lineRoundingAgrees(186, 0.37, 499)).toBe(false);
  });

  it("allows under a cent per unit, and not a full cent: 2 × $5.00", () => {
    // The true unit price is in ($4.99, $5.01), so the total is in ($9.98, $10.02).
    expect(lineRoundingAgrees(999, 2, 500)).toBe(true);
    expect(lineRoundingAgrees(1000, 2, 500)).toBe(true);
    expect(lineRoundingAgrees(1001, 2, 500)).toBe(true);
    expect(lineRoundingAgrees(998, 2, 500)).toBe(false);
    expect(lineRoundingAgrees(1002, 2, 500)).toBe(false);
  });

  it("is exact for one unit at a whole-cent price", () => {
    expect(lineRoundingAgrees(500, 1, 500)).toBe(true);
    expect(lineRoundingAgrees(501, 1, 500)).toBe(false);
  });

  it("refuses a total no rounding or truncation explains: 3 × $3.30 as $10.00", () => {
    expect(lineRoundingAgrees(1000, 3, 330)).toBe(false);
  });

  it("ignores floating-point noise in quantity × unit price", () => {
    // 0.1 × 300 is 30.000000000000004.
    expect(lineRoundingAgrees(30, 0.1, 300)).toBe(true);
    expect(lineRoundingAgrees(31, 0.1, 300)).toBe(false);
  });
});

describe("receiptMath", () => {
  const none = { shippingCents: 0, taxCents: 0, tipCents: 0, feeCents: 0, discountCents: 0 };

  it("balances lines + shipping + tax − discount against the total, and names a line no rounding explains", () => {
    const lines = [{ quantity: 3, unitPriceCents: 333, totalPriceCents: 1000 }, { quantity: 1, unitPriceCents: 500, totalPriceCents: 600 }];
    expect(receiptMath(lines, { ...none, shippingCents: 200, taxCents: 100, discountCents: 50 }, 1850)).toEqual({ differenceCents: 0, disagreeing: [1], balanced: false });
    expect(receiptMath(lines.slice(0, 1), none, 1001)).toEqual({ differenceCents: -1, disagreeing: [], balanced: false });
  });

  it("counts the tip toward the total", () => {
    const lines = [{ quantity: 1, unitPriceCents: 1000, totalPriceCents: 1000 }];
    expect(receiptMath(lines, { ...none, tipCents: 300 }, 1300).balanced).toBe(true);
    expect(receiptMath(lines, { ...none, tipCents: 300 }, 1000).differenceCents).toBe(300);
  });

  it("counts the fee toward the total", () => {
    const lines = [{ quantity: 1, unitPriceCents: 1000, totalPriceCents: 1000 }];
    expect(receiptMath(lines, { ...none, feeCents: 125 }, 1125).balanced).toBe(true);
    expect(receiptMath(lines, { ...none, feeCents: 125 }, 1000).differenceCents).toBe(125);
  });
});
