import type { RecordedBlock } from "@/lib/membership/checkGate";
import type { GrantSubject } from "@/lib/membership/selfGrantGuard";

export type DepartedPerson = { id: number; householdId: number };

/** A still-BLOCKED review recorded against the application, and the person it names, if any. */
export type BlockingReview = { id: number; subjectPerson: DepartedPerson | null };

/** What a release covers: the step the application was blocked from, the reviews, and each of their people once. */
export type DepartedBlock = { from: RecordedBlock["from"]; reviewIds: number[]; people: DepartedPerson[] };

/**
 * What a release of this household's BLOCKED application covers, or null when it can't
 * be released: every blocking review must name someone who has left the household, and
 * nobody in it may hold a blocked review. `block` is null when something other than a
 * check review blocked the application; `presentBlocked` counts the blocked reviews of
 * people in the household now.
 */
export function departedBlock(householdId: number, block: RecordedBlock | null, blocking: BlockingReview[], presentBlocked: number): DepartedBlock | null {
    if (!block) return null;
    const people = blocking.flatMap((r) => (r.subjectPerson ? [r.subjectPerson] : []));
    if (!blocking.length || people.length < blocking.length || people.some((p) => p.householdId === householdId)) return null;
    if (presentBlocked) return null;
    return { from: block.from, reviewIds: blocking.map((r) => r.id), people: [...new Map(people.map((p) => [p.id, p])).values()] };
}

/** Who a release lands on: the released household and each departed person. */
export const releaseSubjects = (householdId: number, people: DepartedPerson[]): GrantSubject[] =>
    [{ householdId }, ...people.map((p) => ({ personId: p.id, householdId: p.householdId }))];

/** The households a release's subjects are in. */
export const releaseHouseholds = (householdId: number, people: DepartedPerson[]): number[] =>
    [householdId, ...people.map((p) => p.householdId)];

/** Why the Board can't release an application whose household is denied. */
export const DENIED_RELEASE_REFUSAL = "This household has been denied membership, so its application cannot be released.";
