import { isKnownAdult } from "@/lib/programAge";

/** Shown to everyone in a household with no adult lead, which can neither apply for membership nor enroll anyone. */
export const NO_ADULT_LEAD_REFUSAL = "A parent or other adult needs to sign up and add you before your household can apply.";

type LeadAge = { dateOfBirth: Date | string | null; isDeclaredAdult?: boolean | null };

/** Whether any of these leads is known to be 18 or over, by date of birth or the over-25 declaration. A lead with no age doesn't count. */
export function hasAdultLead(leads: readonly LeadAge[], today: Date): boolean {
    return leads.some((lead) => isKnownAdult(lead, today));
}
