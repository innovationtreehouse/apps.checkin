import type { DbClient } from "@/lib/db-client";
import { isOrgAccount } from "@/lib/orgAccount";

export const TREEHOUSE_HOUSEHOLD_REFUSAL =
    "This household belongs to a Treehouse account, which is not a member family. Nobody can be added, moved or merged into it.";

export const TREEHOUSE_SIGN_IN_REFUSAL =
    "A staff member uses a separate Treehouse account, so an address on the Treehouse domain can't be given to someone in a family's household.";

/** A household holding a person with an org-domain email belongs to that Treehouse account. */
export function holdsTreehouseAccount(people: readonly { email: string | null }[]): boolean {
    return people.some((p) => isOrgAccount({ email: p.email }));
}

export async function isTreehouseHousehold(db: DbClient, householdId: number): Promise<boolean> {
    const people = await db.person.findMany({
        where: { householdId, email: { not: null } },
        select: { email: true },
    });
    return holdsTreehouseAccount(people);
}

/**
 * Whether giving `email` to this person would put a Treehouse sign-in in a household
 * with anyone else in it, or in a family's household. Only the Treehouse account,
 * alone in its own household, holds one. `leavingId` names a record the same change
 * deletes, such as the merged-away side of a merge, which doesn't count as anyone else.
 */
export async function refusesTreehouseSignIn(db: DbClient, person: { id: number; householdId: number }, email: unknown, leavingId?: number): Promise<boolean> {
    if (typeof email !== "string" || !isOrgAccount({ email })) return false;
    const notCounted = leavingId === undefined ? [person.id] : [person.id, leavingId];
    const others = await db.person.count({ where: { householdId: person.householdId, id: { notIn: notCounted } } });
    return others > 0 || !(await isTreehouseHousehold(db, person.householdId));
}

/** Whether a new member with `email` would bring a Treehouse account into a household; it never may. */
export function joinsWithTreehouseSignIn(email: unknown): boolean {
    return typeof email === "string" && isOrgAccount({ email });
}

/** A Treehouse sign-in was refused for someone, found under the household lock. */
export class TreehouseSignInError extends Error {
    readonly status = 409;
    constructor() {
        super(TREEHOUSE_SIGN_IN_REFUSAL);
    }
}

/** A person was refused a place in a Treehouse account's household. */
export class TreehouseHouseholdError extends Error {
    readonly status = 409;
    constructor() {
        super(TREEHOUSE_HOUSEHOLD_REFUSAL);
    }
}
