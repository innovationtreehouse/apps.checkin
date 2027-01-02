import { type AgeFacts, isKnownAdult, isYouthPerson } from "@/lib/programAge";

/**
 * Maximum number of leads a single household may have.
 * This is policy, not schema shape — change it here, not in a migration.
 */
export const MAX_HOUSEHOLD_LEADS = 2;

type LeadStanding = { isHouseholdLead: boolean; householdId: number };

export type PromotionFacts = {
    /** The person to promote, or null when there is no such person. */
    person: (LeadStanding & AgeFacts) | null;
    /** The household they are to lead. */
    householdId: number;
    /** Whether that household is denied membership. */
    denied: boolean;
    /** The first lead of a household just created for them, whose age is asked for next. */
    founding: boolean;
    /** How many leads the household has now. */
    leadCount: number;
    today: Date;
};

export type PromotionVerdict = "mismatch" | "already_lead" | "denied" | "youth" | "age_unknown" | "limit" | "promote";

/** Whether this person may be made a lead of the household. ORDER MATTERS: the first answer that applies is the one given. */
export function judgePromotion({ person, householdId, denied, founding, leadCount, today }: PromotionFacts): PromotionVerdict {
    // A person leads only their own household.
    if (person && person.householdId !== householdId) return "mismatch";
    // Before the deny: re-saving an existing lead promotes nobody.
    if (person?.isHouseholdLead) return "already_lead";
    if (denied) return "denied";
    if (person && isYouthPerson(person, today)) return "youth";
    if (person && !founding && !isKnownAdult(person, today)) return "age_unknown";
    if (leadCount >= MAX_HOUSEHOLD_LEADS) return "limit";
    return "promote";
}

export type LeadRemovalFacts = {
    /** The person to demote, or null when there is no such person. */
    person: LeadStanding | null;
    householdId: number;
    /** How many leads the household has now, this person included. */
    leadCount: number;
    /** {@link leavesNoReachableLead} for this person no longer being a lead. */
    leavesNoReachableLead: boolean;
};

export type LeadRemovalVerdict = "mismatch" | "not_lead" | "last_lead" | "last_lead_with_email" | "remove";

/** Whether this person may stop being a lead of the household. ORDER MATTERS: the first answer that applies is the one given. */
export function decideLeadRemoval({ person, householdId, leadCount, leavesNoReachableLead }: LeadRemovalFacts): LeadRemovalVerdict {
    if (person && person.householdId !== householdId) return "mismatch";
    if (!person?.isHouseholdLead) return "not_lead";
    if (leadCount <= 1) return "last_lead";
    if (leavesNoReachableLead) return "last_lead_with_email";
    return "remove";
}

export const hasEmail = (email: unknown): boolean => typeof email === "string" && email.trim() !== "";

/** A change to one lead. `email` undefined keeps the stored address; `isLead` false drops them as a lead. */
export type LeadChange = { email?: unknown; isLead?: boolean };

/**
 * Whether changing `personId` to `after` leaves these leads with none who has an email, when
 * one has now. Leads with no email among them already are left alone. `leavingId` is another
 * lead who goes in the same change.
 */
export function leavesNoReachableLead(
    leads: readonly { id: number; email: string | null }[],
    personId: number,
    after: LeadChange,
    leavingId?: number,
): boolean {
    if (!leads.some((l) => hasEmail(l.email))) return false;
    return !leads.filter((l) => l.id !== leavingId).some((l) => l.id !== personId
        ? hasEmail(l.email)
        : after.isLead !== false && hasEmail(after.email === undefined ? l.email : after.email));
}
