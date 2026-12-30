import type { ProcessStatus } from "@/lib/membership/lifecycle";
import { type AgeFacts, isYouthPerson } from "@/lib/programAge";

/** Under 18 by a recorded date of birth, or recorded as a child. A person of unknown age is not a known minor. */
export function isKnownMinor(person: AgeFacts, today: Date): boolean {
    return !person.isDeclaredAdult && isYouthPerson(person, today);
}

type Marker = { id: number; householdId: number | null; isHouseholdLead: boolean; isSysAdminOrBoard: boolean };
type MarkedPerson = AgeFacts & { id: number; householdId: number | null };
export type MarkRefusal = { code: "not_found" | "not_lead" | "wrong_phase"; message: string };

const NOT_FOUND: MarkRefusal = { code: "not_found", message: "Person not found." };
const NOT_LEAD: MarkRefusal = { code: "not_lead", message: "Only a household lead can mark another person's check started." };

/** Why `actor` can't mark `subject`'s check started, or null when they can. Either is null when no such person exists. */
export function markRefusal(actor: Marker | null, subject: MarkedPerson | null, today: Date): MarkRefusal | null {
    if (!actor) return NOT_FOUND;
    // Only the Board and sysadmins learn whether an id exists; anyone else is told only that they may not mark it.
    if (!subject) return actor.isSysAdminOrBoard ? NOT_FOUND : NOT_LEAD;
    const leadsSubjectHousehold = actor.isHouseholdLead && actor.householdId !== null && actor.householdId === subject.householdId;
    if (actor.id !== subject.id && !leadsSubjectHousehold && !actor.isSysAdminOrBoard) return NOT_LEAD;
    if (isKnownMinor(subject, today)) return { code: "wrong_phase", message: "A person under 18 is never background-checked." };
    return null;
}

type OpenReview = { id: number; status: ProcessStatus; requestedForHouseholdId: number | null };
export type CheckStartedPlan =
    | { action: "leave"; reviewId: number }
    | { action: "create" }
    | { action: "stamp"; reviewId: number; fillsHousehold: boolean };

/**
 * What marking does to the subject's open reviews, given newest first: a blocked one is
 * left as it is, else the newest is stamped, else one is created. `fillsHousehold` when
 * the stamped review has no requested household and the subject has one to give it.
 */
export function checkStartedPlan(openReviews: readonly OpenReview[], subjectHouseholdId: number | null): CheckStartedPlan {
    const blocked = openReviews.find((r) => r.status === "BLOCKED");
    if (blocked) return { action: "leave", reviewId: blocked.id };
    const review = openReviews[0];
    if (!review) return { action: "create" };
    return { action: "stamp", reviewId: review.id, fillsHousehold: review.requestedForHouseholdId === null && subjectHouseholdId !== null };
}
