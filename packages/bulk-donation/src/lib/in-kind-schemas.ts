// The bodies the in-kind gift routes accept. The gift forms check the same schemas before sending,
// so this file imports nothing that reaches the database.
import { InKindDonorEntrySchema } from "@checkin/receipt-types";
import { z } from "zod";

export const MAX_IN_KIND_LINE_QUANTITY = 100_000;
export const MAX_IN_KIND_LINE_VALUE_CENTS = 100_000_000;
export const MAX_IN_KIND_LINES = 200;
/** A ceiling on a gift's suggested total ($1,000,000); the large-value warning is separate. */
export const MAX_IN_KIND_TOTAL_CENTS = 100_000_000;
export const MAX_IN_KIND_DESCRIPTION = 500;

export const ManualInKindInputSchema = z.object({
  donor: InKindDonorEntrySchema,
  donationDate: z.iso.date(),
  lines: z
    .array(
      z.object({
        gtin13: z.string().min(1),
        quantity: z.number().int().positive().max(MAX_IN_KIND_LINE_QUANTITY),
        /** What was given; never the donor. */
        description: z.string().trim().max(MAX_IN_KIND_DESCRIPTION).nullable().optional(),
        /** Ops' suggestion for the line's total value, not per unit; finance decides the value. */
        suggestedValueCents: z.number().int().nonnegative().max(MAX_IN_KIND_LINE_VALUE_CENTS).nullable().optional(),
      }),
    )
    .min(1)
    .max(MAX_IN_KIND_LINES)
    .refine((lines) => lines.reduce((sum, l) => sum + (l.suggestedValueCents ?? 0), 0) <= MAX_IN_KIND_TOTAL_CENTS, {
      message: "The suggested total is over the limit",
    }),
});
export type ManualInKindInput = z.infer<typeof ManualInKindInputSchema>;

export const InKindDecisionInputSchema = z.object({
  outcome: z.enum(["accept", "refuse", "return"]),
  bucketId: z.number().int().positive().optional(),
  lineValues: z
    .array(z.object({ lineId: z.number().int().positive(), valueCents: z.number().int().positive().max(MAX_IN_KIND_LINE_VALUE_CENTS) }))
    .max(MAX_IN_KIND_LINES)
    .refine((values) => values.reduce((sum, v) => sum + v.valueCents, 0) <= MAX_IN_KIND_TOTAL_CENTS, { message: "The gift's total is over the limit" })
    .optional(),
  /** The decider's attestation that they are outside the donor's household; the app cannot check it. */
  confirmOutsideDonorHousehold: z.literal(true),
  /** The decider's attestation that the goods exist and arrived, not only the receipt; a first accept requires it. */
  confirmGoodsReceived: z.literal(true).optional(),
});
export type InKindDecisionInput = z.infer<typeof InKindDecisionInputSchema>;

export const MAX_QB_ID = 64;
export const MAX_IN_KIND_QB_REASON = 500;

const qbId = z.string().trim().min(1).max(MAX_QB_ID);

export const InKindQbResolveInputSchema = z.union([
  z.object({ action: z.literal("book") }).strict(),
  z.object({
    action: z.literal("skip"),
    basis: z.enum(["booked_by_hand", "not_to_book"]),
    reason: z.string().trim().min(1, "A reason is required to skip").max(MAX_IN_KIND_QB_REASON),
    /** Finance checked QuickBooks themselves: skip even when the app can't tell whether it booked the gift. */
    checkedQuickBooks: z.boolean().optional(),
  }).strict(),
  z.object({ action: z.literal("match"), journalEntryId: qbId }).strict(),
  z.object({ action: z.literal("match"), depositId: qbId, purchaseId: qbId }).strict(),
  z.object({ action: z.literal("clear"), reason: z.string().trim().min(1, "A reason is required to clear a note").max(MAX_IN_KIND_QB_REASON) }).strict(),
  z.object({ action: z.literal("set-account"), lineId: z.number().int().positive(), quickBooksAccountId: z.string().trim().regex(/^\d{1,64}$/, "A QuickBooks account id is digits") }).strict(),
]);
export type InKindQbResolveInput = z.infer<typeof InKindQbResolveInputSchema>;
