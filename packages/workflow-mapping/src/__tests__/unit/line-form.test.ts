import { describe, expect, it } from "vitest";
import { lineFormBody, lineFormStart, lineFormUnchanged, suggestedStockCount, type LineFormFields } from "../../lib/line-form";
import { AssociateBodySchema, ProposeBodySchema } from "../../services/lineItemService";

const complete: LineFormFields = {
  gtin13: "0022222222220",
  name: "  Towels ",
  categoryId: "3",
  subcategoryId: "12",
  usage: "Durable",
  conversionFactor: 6,
  stockCount: null,
};

describe("lineFormBody", () => {
  it("builds an associate body the route accepts", () => {
    const body = lineFormBody("associate", complete);
    expect(body).toEqual({ gtin13: "0022222222220", conversionFactor: 6 });
    expect(AssociateBodySchema.safeParse(body).success).toBe(true);
  });

  it("gives no associate body until an item is chosen", () => {
    expect(lineFormBody("associate", { ...complete, gtin13: null })).toBeNull();
  });

  it("builds a propose body the route accepts", () => {
    const body = lineFormBody("propose", complete);
    expect(body).toEqual({
      proposedName: "Towels", proposedCategoryId: 3, proposedSubcategoryId: 12, proposedUsageBehavior: "Durable", conversionFactor: 6,
    });
    expect(ProposeBodySchema.safeParse(body).success).toBe(true);
  });

  it.each(["associate", "propose"] as const)("carries a chosen stock count in the %s body", (form) => {
    expect(lineFormBody(form, { ...complete, stockCount: 8 })).toMatchObject({ stockCount: 8 });
  });

  it.each<[string, Partial<LineFormFields>]>([
    ["a blank name", { name: "   " }],
    ["no category", { categoryId: null }],
    ["no subcategory", { subcategoryId: null }],
    ["no usage behavior", { usage: null }],
    ["a usage behavior the catalog doesn't have", { usage: "Disposable" }],
  ])("gives no propose body with %s", (_, missing) => {
    expect(lineFormBody("propose", { ...complete, ...missing })).toBeNull();
  });
});

describe("ProposeBodySchema", () => {
  it("refuses a usage behavior the catalog doesn't have, before any GTIN is allocated", () => {
    const body = { proposedName: "Towels", proposedCategoryId: 3, proposedSubcategoryId: 12, proposedUsageBehavior: "Disposable" };
    expect(ProposeBodySchema.safeParse(body).success).toBe(false);
  });
});

describe("lineFormStart", () => {
  it("saving a decided line unchanged keeps its part and conversion factor", () => {
    const start = lineFormStart({ assignedGtin13: "0022222222220", proposedName: null, conversionFactor: 12 });
    expect(lineFormBody("associate", start)).toEqual({ gtin13: "0022222222220", conversionFactor: 12 });
  });

  it("saving a line on a provisional part unchanged keeps its part and stock count", () => {
    const start = lineFormStart({ assignedGtin13: null, provisionalItemGtin13: "0200002700001", proposedName: "Jig", conversionFactor: 3, stockCount: 8 });
    expect(lineFormBody("associate", start)).toEqual({ gtin13: "0200002700001", conversionFactor: 3, stockCount: 8 });
  });

  it("keeps the name and factor when a proposed line is re-proposed", () => {
    const start = lineFormStart({ assignedGtin13: null, proposedName: "Towels", conversionFactor: 4 });
    expect(lineFormBody("propose", { ...start, categoryId: "3", subcategoryId: "12", usage: "Durable" }))
      .toMatchObject({ proposedName: "Towels", conversionFactor: 4 });
  });
});

describe("lineFormUnchanged", () => {
  const start = lineFormStart({ assignedGtin13: "0022222222220", proposedName: null, conversionFactor: 12 });

  it("is unchanged while a decided line keeps its part and factor", () => {
    expect(lineFormUnchanged("associate", start, { ...start })).toBe(true);
  });

  it("ignores fields the associate body doesn't carry", () => {
    expect(lineFormUnchanged("associate", start, { ...start, name: "Towels" })).toBe(true);
  });

  it.each<[string, Partial<LineFormFields>]>([
    ["another part", { gtin13: "0033333333330" }],
    ["another factor", { conversionFactor: 6 }],
    ["a stock count", { stockCount: 8 }],
  ])("is changed with %s", (_, edit) => {
    expect(lineFormUnchanged("associate", start, { ...start, ...edit })).toBe(false);
  });

  it("is changed once a proposal is complete", () => {
    expect(lineFormUnchanged("propose", start, { ...complete })).toBe(false);
  });
});

describe("suggestedStockCount", () => {
  it.each([[7.5, 8], [7.4, 7], [6.002, 6], [0.2, 1]])("suggests a whole number for %d: %d", (converted, suggested) => {
    expect(suggestedStockCount(converted)).toBe(suggested);
  });
});
