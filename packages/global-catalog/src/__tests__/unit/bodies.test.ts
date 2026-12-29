import { describe, expect, it } from "vitest";
import {
  CategoryBodySchema,
  ItemCreateBodySchema,
  ItemUpdateBodySchema,
  ProvisionalApproveBodySchema,
  ProvisionalMapBodySchema,
  ProvisionalRejectBodySchema,
  SubcategoryCreateBodySchema,
  SubcategoryUpdateBodySchema,
} from "../../lib/bodies";

const SCHEMAS = {
  category: CategoryBodySchema,
  "new subcategory": SubcategoryCreateBodySchema,
  "renamed subcategory": SubcategoryUpdateBodySchema,
  "new item": ItemCreateBodySchema,
  "edited item": ItemUpdateBodySchema,
  approval: ProvisionalApproveBodySchema,
  rejection: ProvisionalRejectBodySchema,
  mapping: ProvisionalMapBodySchema,
};
type Kind = keyof typeof SCHEMAS;
const VALID: Record<Kind, Record<string, unknown>> = {
  category: { name: "Tools", letter: "T" },
  "new subcategory": { name: "Blades", number: 7, categoryId: 2 },
  "renamed subcategory": { name: "Blades" },
  "new item": { name: "Saw", categoryId: 2, subcategoryId: 4, usageBehavior: "Durable" },
  "edited item": { name: "Saw", usageBehavior: "Durable" },
  approval: { name: "Saw", categoryId: 2, subcategoryId: 4, usageBehavior: "Durable" },
  rejection: { rejectionReason: "Duplicate" },
  mapping: { realGtin13: "0200030200427" },
};
const KINDS = Object.keys(SCHEMAS) as Kind[];

/** The fields the schema refuses once `patch` is laid over a valid body. */
const refused = (kind: Kind, patch: Record<string, unknown>) =>
  SCHEMAS[kind].safeParse({ ...VALID[kind], ...patch }).error?.issues.map((issue) => issue.path[0]) ?? [];

describe("catalog request bodies", () => {
  it.each(KINDS)("accepts a valid %s unchanged", (kind) => {
    expect(SCHEMAS[kind].parse(VALID[kind])).toEqual(VALID[kind]);
  });

  it.each(KINDS.filter((kind) => "name" in VALID[kind]))("refuses a blank or space-only name on a %s", (kind) => {
    expect(refused(kind, { name: "" })).toEqual(["name"]);
    expect(refused(kind, { name: "   " })).toEqual(["name"]);
  });

  it("trims a name and capitalizes a letter", () => {
    expect(CategoryBodySchema.parse({ name: " Tools ", letter: "t" })).toEqual({ name: "Tools", letter: "T" });
  });

  it.each(["", "1", "TT", "É"])("refuses the category letter %j", (letter) => {
    expect(refused("category", { letter })).toEqual(["letter"]);
  });

  it.each([0, 100, 2.5])("refuses the subcategory number %d", (number) => {
    expect(refused("new subcategory", { number })).toEqual(["number"]);
  });

  it("refuses an item with nothing chosen", () => {
    expect(refused("new item", { categoryId: NaN, subcategoryId: NaN, usageBehavior: "" })).toEqual(["categoryId", "subcategoryId", "usageBehavior"]);
  });

  it("refuses a field an item edit or an approval does not take", () => {
    expect(ItemUpdateBodySchema.safeParse({ ...VALID["edited item"], categoryId: 3 }).success).toBe(false);
    expect(ProvisionalApproveBodySchema.safeParse({ ...VALID.approval, gtin13: "1" }).success).toBe(false);
  });

  it("refuses a space-only rejection reason and an empty Part ID", () => {
    expect(refused("rejection", { rejectionReason: "   " })).toEqual(["rejectionReason"]);
    expect(refused("mapping", { realGtin13: "" })).toEqual(["realGtin13"]);
  });
});
