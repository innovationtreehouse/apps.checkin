import { USAGE_BEHAVIORS, type UsageBehavior } from "@checkin/receipt-types";
import { fieldErrors } from "./field-errors";
import { AssociateBodySchema, ProposeBodySchema, type AssociateBody, type ProposeBody } from "./line-bodies";

export type LineFormKind = "associate" | "propose";

/** What the receipt page's Associate / Propose form holds; Selects give null until a value is picked. */
export interface LineFormFields {
  gtin13: string | null;
  name: string;
  categoryId: string | null;
  subcategoryId: string | null;
  usage: string | null;
  conversionFactor: number;
  /** The stock to add in place of quantity × factor; null for none. */
  stockCount: number | null;
}

/** The form's starting fields for a line: its current catalog or provisional part, proposed name, conversion factor and stock count. */
export function lineFormStart(line: {
  assignedGtin13: string | null;
  provisionalItemGtin13?: string | null;
  proposedName: string | null;
  conversionFactor: number;
  stockCount?: number | null;
}): LineFormFields {
  return {
    gtin13: line.assignedGtin13 ?? line.provisionalItemGtin13 ?? null,
    name: line.proposedName ?? "",
    categoryId: null,
    subcategoryId: null,
    usage: null,
    conversionFactor: line.conversionFactor,
    stockCount: line.stockCount ?? null,
  };
}

/** The count to suggest for a quantity × factor that isn't whole: the nearest whole number, at least 1. */
export function suggestedStockCount(converted: number): number {
  return Math.max(1, Math.round(converted));
}

function isUsageBehavior(usage: string | null): usage is UsageBehavior {
  return (USAGE_BEHAVIORS as readonly (string | null)[]).includes(usage);
}

/** The request body for the line's associate or propose route, or null while a required field is unset. */
export function lineFormBody(form: LineFormKind, f: LineFormFields): AssociateBody | ProposeBody | null {
  const stockCount = f.stockCount === null ? {} : { stockCount: f.stockCount };
  if (form === "associate") return f.gtin13 ? { gtin13: f.gtin13, conversionFactor: f.conversionFactor, ...stockCount } : null;
  const proposedName = f.name.trim();
  if (!proposedName || !f.categoryId || !f.subcategoryId || !isUsageBehavior(f.usage)) return null;
  return {
    proposedName,
    proposedCategoryId: Number(f.categoryId),
    proposedSubcategoryId: Number(f.subcategoryId),
    proposedUsageBehavior: f.usage,
    conversionFactor: f.conversionFactor,
    ...stockCount,
  };
}

/** The largest stock count or units per receipt unit the server takes: both are stored as 32-bit integers. */
export const MAX_STOCK_COUNT = 2_147_483_647;

const WHOLE_NUMBER_WORDS = `Enter a whole number from 1 to ${MAX_STOCK_COUNT.toLocaleString("en-US")}`;

const LINE_FIELD_WORDS: Record<keyof AssociateBody | keyof ProposeBody, string> = {
  gtin13: "Choose an item",
  proposedName: "Enter a name",
  proposedCategoryId: "Choose a category",
  proposedSubcategoryId: "Choose a subcategory",
  proposedUsageBehavior: "Choose a usage behavior",
  conversionFactor: WHOLE_NUMBER_WORDS,
  stockCount: WHOLE_NUMBER_WORDS,
};

/** What to fix in each field of a body the line's route would refuse, or null when it would accept it. */
export function lineFormErrors(form: LineFormKind, body: AssociateBody | ProposeBody) {
  return fieldErrors(form === "associate" ? AssociateBodySchema : ProposeBodySchema, body, LINE_FIELD_WORDS);
}

/** Whether saving would send the same body as the line's starting fields, so nothing would change. */
export function lineFormUnchanged(form: LineFormKind, start: LineFormFields, f: LineFormFields): boolean {
  return JSON.stringify(lineFormBody(form, f)) === JSON.stringify(lineFormBody(form, start));
}
