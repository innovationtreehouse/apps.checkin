/** The request bodies the catalog's routes parse and its forms check before sending. Browser-safe: no Prisma or database import. */
import { USAGE_BEHAVIORS } from "@checkin/receipt-types";
import { z } from "zod";

// trim before min(1) so whitespace-only text is rejected, not stored empty.
const requiredText = z.string().trim().min(1);
const rowId = z.number().int().positive();

export const CategoryBodySchema = z.object({
  name: requiredText,
  letter: z
    .string()
    .regex(/^[A-Z]$/i, "letter must be a single A-Z letter")
    .transform((s) => s.toUpperCase()),
});

export const SubcategoryCreateBodySchema = z.object({
  name: requiredText,
  number: z.number().int().min(1).max(99),
  categoryId: rowId,
});
export const SubcategoryUpdateBodySchema = z.object({ name: requiredText });

export const ItemCreateBodySchema = z.object({
  name: requiredText,
  categoryId: rowId,
  subcategoryId: rowId,
  usageBehavior: z.enum(USAGE_BEHAVIORS),
});
export const ItemUpdateBodySchema = z
  .object({
    name: requiredText,
    usageBehavior: z.enum(USAGE_BEHAVIORS).optional(),
  })
  .strict();

export const ProvisionalApproveBodySchema = z
  .object({
    name: requiredText.optional(),
    categoryId: rowId.optional(),
    subcategoryId: rowId.optional(),
    usageBehavior: z.string().optional(),
  })
  .strict();
export const ProvisionalRejectBodySchema = z.object({ rejectionReason: requiredText });
export const ProvisionalMapBodySchema = z.object({ realGtin13: z.string().min(1) });
