import { describe, expect, it } from "vitest";
import { convertedQuantity, NEEDS_STOCK_COUNT, ResolvedInventoryDeltaSchema, stockUnits } from "@checkin/receipt-types";

describe("convertedQuantity", () => {
  // Plain float multiplication gives 21.000000000000004-style results for some of these.
  it.each([
    [2.1, 10, 21],
    [1.15, 100, 115],
    [1.1, 30, 33],
    [2.5, 36, 90],
    [2.5, 3, 7.5],
    [6.002, 1, 6.002],
    [3, 2, 6],
  ])("%d × %d = %d", (quantity, factor, product) => {
    expect(convertedQuantity(quantity, factor)).toBe(product);
  });
});

describe("stockUnits", () => {
  it("is the product when that is whole, and null when it isn't", () => {
    expect(stockUnits({ quantity: 2.5, conversionFactor: 36 })).toBe(90);
    expect(stockUnits({ quantity: 2.5, conversionFactor: 3 })).toBeNull();
  });

  it("is the chosen count, whether or not the product is whole", () => {
    expect(stockUnits({ quantity: 2.5, conversionFactor: 3, stockCount: 8 })).toBe(8);
    expect(stockUnits({ quantity: 2, conversionFactor: 3, stockCount: 5 })).toBe(5);
  });
});

describe("ResolvedInventoryDeltaSchema", () => {
  const delta = (line: object) => ({
    receiptId: "r-1", orgId: "org", retailer: null,
    lineItems: [{ lineItemId: 1, gtin13: "0000000000017", quantityDelta: 2.5, isDelayed: false, conversionFactor: 3, conversionVersion: 1, ...line }],
  });

  it("takes a part-unit line whose product is whole or that carries a count", () => {
    expect(ResolvedInventoryDeltaSchema.safeParse(delta({ conversionFactor: 36 })).success).toBe(true);
    expect(ResolvedInventoryDeltaSchema.safeParse(delta({ stockCount: 8 })).success).toBe(true);
  });

  it("refuses one with neither", () => {
    expect(ResolvedInventoryDeltaSchema.safeParse(delta({})).error?.issues).toMatchObject([{ path: ["lineItems", 0, "quantityDelta"], message: NEEDS_STOCK_COUNT }]);
  });

  it.each([0, -1, 7.5])("refuses a stock count of %d", (stockCount) => {
    expect(ResolvedInventoryDeltaSchema.safeParse(delta({ stockCount })).success).toBe(false);
  });
});
