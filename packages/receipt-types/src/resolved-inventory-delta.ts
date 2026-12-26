import { z } from "zod";
import { stockCountSchema, stockUnits } from "./stock-units";

/** The refusal of a line whose quantity × factor isn't whole and that carries no count. */
export const NEEDS_STOCK_COUNT = "quantity × conversion factor isn't a whole number, so the line needs a stock count";

export const ResolvedInventoryDeltaLineItemSchema = z.object({
  lineItemId: z.number().int(),
  gtin13: z.string(),
  // The receipt quantity; may be a part unit (2.5 yards) as long as the line resolves to whole stock.
  quantityDelta: z.number().positive(),
  isDelayed: z.boolean(),
  // Set when gtin13 is a provisional GTIN awaiting catalog resolution.
  // provisionalName carries the receipt line description so the receiving
  // app can create a placeholder tracking record for later remap.
  isProvisional: z.boolean().optional(),
  provisionalName: z.string().optional(),
  // Conversion factor = inventory units per receipt-line unit (integer,
  // positive). The producer sends RAW quantityDelta + this factor; the
  // receiving app adds `stockUnits` of the line to the live total, and records
  // the quantity, the factor and any stockCount in its log.
  // Defaults to 1 so pre-conversion-era payloads still parse (forward-only).
  conversionFactor: z.number().int().positive().default(1),
  // Stamp of the catalog factor revision this delta was computed under.
  // Audit/detection only — never triggers retroactive recompute.
  conversionVersion: z.number().int().positive().default(1),
  // The count a person chose for the line, added to stock in place of quantity × factor.
  stockCount: stockCountSchema.optional(),
}).refine((line) => stockUnits({ ...line, quantity: line.quantityDelta }) !== null, { path: ["quantityDelta"], error: NEEDS_STOCK_COUNT });

export const ResolvedInventoryDeltaSchema = z.object({
  receiptId: z.string(),
  orgId: z.string(),
  retailer: z.string().nullable(),
  lineItems: z.array(ResolvedInventoryDeltaLineItemSchema).min(1),
});

export type ResolvedInventoryDeltaLineItem = z.infer<typeof ResolvedInventoryDeltaLineItemSchema>;
export type ResolvedInventoryDelta = z.infer<typeof ResolvedInventoryDeltaSchema>;
