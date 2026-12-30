import { stockCountSchema, USAGE_BEHAVIORS } from "@checkin/receipt-types";
import { z } from "zod";

export const AssociateBodySchema = z.object({
  gtin13: z.string().min(1),
  // Inventory units per receipt-line unit; integer, defaults to 1 ("each").
  conversionFactor: z.number().int().positive().optional(),
  // The stock to add in place of quantity × factor; absent means none is chosen.
  stockCount: stockCountSchema.optional(),
});
export type AssociateBody = z.infer<typeof AssociateBodySchema>;

export const ProposeBodySchema = z.object({
  proposedName: z.string().min(1),
  proposedCategoryId: z.number().int().positive(),
  proposedSubcategoryId: z.number().int().positive(),
  proposedUsageBehavior: z.enum(USAGE_BEHAVIORS),
  // Human-entered: inventory units per receipt-line unit. Integer, default 1.
  conversionFactor: z.number().int().positive().optional(),
  // The stock to add in place of quantity × factor; absent means none is chosen.
  stockCount: stockCountSchema.optional(),
});
export type ProposeBody = z.infer<typeof ProposeBodySchema>;
