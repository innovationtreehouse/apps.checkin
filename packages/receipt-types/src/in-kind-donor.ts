import { z } from "zod";

export const DONOR_NAME_MAX = 100;
export const DONOR_COMPANY_MAX = 200;
export const DONOR_EMAIL_MAX = 254;

/** The one way to record a gift of goods without the donor's email. */
export const NO_DONOR_EMAIL_LABEL = "Donor has no email and doesn't want a gift receipt";
export const DONOR_EMAIL_MISSING = `Enter the donor's email, or tick "${NO_DONOR_EMAIL_LABEL}"`;
const EMAIL_AND_BOX = `A donor with an email can't also have "${NO_DONOR_EMAIL_LABEL}" ticked`;

/** A donor's address, trimmed and lower-cased. */
export const DonorEmailSchema = z.string().trim().toLowerCase().pipe(z.email().max(DONOR_EMAIL_MAX));

/** Every gift of goods carries exactly one of the donor's email or the no-email box. */
export function donorEmailRule(v: { email?: string | null; noEmail?: boolean }, ctx: z.RefinementCtx): void {
  const hasEmail = v.email !== undefined && v.email !== null;
  if (v.noEmail && hasEmail) ctx.addIssue({ code: "custom", path: ["email"], message: EMAIL_AND_BOX });
  if (!v.noEmail && !hasEmail) ctx.addIssue({ code: "custom", path: ["email"], message: DONOR_EMAIL_MISSING });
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
 * X13 donor rules. Upload, the receipt's donor sync and donations all check with this schema,
 * so a donor upload accepts is one donations accepts. Names are trimmed; blank is refused.
 */
export const InKindDonorSchema = InKindDonorFieldsSchema.superRefine(donorEmailRule);
export type InKindDonor = z.infer<typeof InKindDonorSchema>;
