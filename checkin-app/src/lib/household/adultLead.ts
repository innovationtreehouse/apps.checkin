import { isKnownAdult } from "@/lib/programAge";

/** Refuses a household with no adult lead, which can neither apply for membership nor enroll anyone. */
export const NO_ADULT_LEAD_REFUSAL = "A parent or other adult needs to sign up and add you before your household can apply.";

/** Shown to someone with no age on file whose household has no adult lead: their own age may settle it. */
export const ADD_OWN_AGE_TO_APPLY = "Add your date of birth, or confirm you are over 25, before your household can apply.";

type LeadAge = { dateOfBirth: Date | string | null; isDeclaredAdult?: boolean | null };

/** Whether any of these leads is known to be 18 or over, by date of birth or the over-25 declaration. A lead with no age doesn't count. */
export function hasAdultLead(leads: readonly LeadAge[], today: Date): boolean {
    return leads.some((lead) => isKnownAdult(lead, today));
}
