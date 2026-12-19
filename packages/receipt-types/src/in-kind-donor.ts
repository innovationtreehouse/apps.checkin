import { z } from "zod";

export const DONOR_NAME_MAX = 100;
export const DONOR_COMPANY_MAX = 200;
export const DONOR_EMAIL_MAX = 254;

/** The one way to record a gift of goods without the donor's email. */
export const NO_DONOR_EMAIL_LABEL = "Donor has no email and doesn't want a gift receipt";
export const DONOR_EMAIL_MISSING = `Enter the donor's email, or tick "${NO_DONOR_EMAIL_LABEL}"`;
const EMAIL_AND_BOX = `A donor with an email can't also have "${NO_DONOR_EMAIL_LABEL}" ticked`;

// The same shape check as the app's isValidEmail: the top-level domain is 2+ letters in any script,
// or a punycode `xn--` label.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.(?:\p{L}{2,}|xn--[a-z0-9-]+)$/iu;

/** A donor's address, trimmed and lower-cased. */
export const DonorEmailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.string().max(DONOR_EMAIL_MAX).regex(EMAIL_RE, "Enter a valid email address"));

const hasEmail = (v: { email?: string | null }): boolean => v.email !== undefined && v.email !== null;

/** A donor never has both the email and the no-email box. */
function notBothRule(v: { email?: string | null; noEmail?: boolean }, ctx: z.RefinementCtx): void {
  if (v.noEmail && hasEmail(v)) ctx.addIssue({ code: "custom", path: ["email"], message: EMAIL_AND_BOX });
}

/** A gift of goods is entered with exactly one of the donor's email or the no-email box. */
export function donorEmailRule(v: { email?: string | null; noEmail?: boolean }, ctx: z.RefinementCtx): void {
  notBothRule(v, ctx);
  if (!v.noEmail && !hasEmail(v)) ctx.addIssue({ code: "custom", path: ["email"], message: DONOR_EMAIL_MISSING });
}

/** The donor's fields without the email rule, for schemas that extend them. */
export const InKindDonorFieldsSchema = z.object({
  firstName: z.string().trim().min(1).max(DONOR_NAME_MAX),
  lastName: z.string().trim().min(1).max(DONOR_NAME_MAX),
  companyName: z.string().trim().max(DONOR_COMPANY_MAX).nullable(),
  email: DonorEmailSchema.nullable(),
  noEmail: z.boolean(),
});

/**
 * X13 donor rules, checked by the receipt's donor sync and by donations. Names are trimmed; blank
 * is refused. A receipt marked in-kind before donor emails existed has neither the email nor the
 * box, so the hand-over accepts that, and accepting the gift waits on finance's first entry.
 */
export const InKindDonorSchema = InKindDonorFieldsSchema.superRefine(notBothRule);
export type InKindDonor = z.infer<typeof InKindDonorSchema>;

/** A donor as entered on a new gift: the email or the box is required. */
export const InKindDonorEntrySchema = InKindDonorFieldsSchema.superRefine(donorEmailRule);
