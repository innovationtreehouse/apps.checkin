import { ServiceError } from "@checkin/component-kit";
import type { DbClient } from "@/lib/db-client";
import { isSignInVerified } from "@/lib/person/filters";

export const SIGN_IN_FIRST = "They need to sign in once before they can hold this position.";
export const ANSWER_HOUSEHOLD_FIRST = "They need to say whether they are joining their household before they can hold this position.";

/** What `positionRefusal` reads, for a Person `select`. */
export const POSITION_ELIGIBILITY_SELECT = { householdJoinPending: true, _count: { select: { accounts: true } } } as const;

/**
 * Why someone may not newly take a position of trust (the positions `trustStatus` lists), or
 * null. Answering no to the household question moves the sign-in to a new person, which would
 * leave the position on a record nobody can sign in to.
 */
export function positionRefusal(person: { householdJoinPending: boolean; _count: { accounts: number } }): string | null {
    if (!isSignInVerified(person)) return SIGN_IN_FIRST;
    return person.householdJoinPending ? ANSWER_HOUSEHOLD_FIRST : null;
}

/** `positionRefusal` for one person, read from the database. */
export async function positionRefusalFor(db: DbClient, personId: number): Promise<string | null> {
    return positionRefusal(await db.person.findUniqueOrThrow({ where: { id: personId }, select: POSITION_ELIGIBILITY_SELECT }));
}

/**
 * Refuses with a 409 anyone who may not newly take a position of trust. Every path that gives
 * one calls this in its transaction, only when the position is new to the person.
 */
export async function assertMayTakePosition(db: DbClient, personId: number): Promise<void> {
    const refusal = await positionRefusalFor(db, personId);
    if (refusal) throw new ServiceError(409, refusal);
}
