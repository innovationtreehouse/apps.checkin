import { type AgeFacts, isKnownAdult, isYouthPerson } from "@/lib/programAge";

type Member = AgeFacts & { id: number; isHouseholdLead?: boolean | null };

/** 18 or over on `today`, an org calendar day ({@link isKnownAdult}). */
export function isAdultAsOf(person: AgeFacts, today: Date): boolean {
    return isKnownAdult(person, today);
}

/** Under 18 on `today`, by DOB or as a recorded child. An unknown age is not a known minor. */
export function isMinorAsOf(person: AgeFacts, today: Date): boolean {
    return isYouthPerson(person, today);
}

/**
 * Whether the household's lead is asked to make `personId` its second lead (a partner or
 * spouse): the household has exactly one lead and `personId` is an adult who isn't one.
 * `members` includes `personId`; `today` is the org's calendar day.
 */
export function secondLeadQuestionDue(members: Member[], personId: number, today: Date): boolean {
    const person = members.find((m) => m.id === personId);
    if (!person || person.isHouseholdLead || !isAdultAsOf(person, today)) return false;
    return members.filter((m) => m.isHouseholdLead).length === 1;
}
