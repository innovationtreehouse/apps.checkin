import type { DbClient } from "@/lib/db-client";
import { isOrgAccount } from "@/lib/orgAccount";

export const TREEHOUSE_HOUSEHOLD_REFUSAL =
    "This household belongs to a Treehouse account, which is not a Treehouse Member household. Nobody can be added, moved or merged into it.";

export const STAFF_APPLICATION_REFUSAL =
    "This is a staff account, so it can't apply for a family membership. Sign in with your personal email to apply.";

/** For a lead signed in with a personal email whose household also holds a staff account. */
export const STAFF_IN_HOUSEHOLD_APPLICATION_REFUSAL =
    "Your household includes a staff account, so it can't apply for a family membership. Contact the Board to sort this out.";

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
 * alone in its own household, holds one.
 */
export async function refusesTreehouseSignIn(db: DbClient, person: { id: number; householdId: number }, email: unknown): Promise<boolean> {
    if (typeof email !== "string" || !isOrgAccount({ email })) return false;
    const others = await db.person.count({ where: { householdId: person.householdId, id: { not: person.id } } });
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
