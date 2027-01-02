import type { DbClient } from "@/lib/db-client";
import prisma from "@/lib/prisma";
import { isActiveOrgMember } from "@/lib/orgMembership";
import { checkStanding, checkValidFor, loadCheckReviews, type CheckReviewFacts, type CheckStanding } from "@/lib/membership/checkStanding";

/** How a refusal names each position: opening a sentence, and inside one. */
const POSITION_NAMES = {
    leader: { opening: "Program Leader", inside: "a Program Leader" },
    administrator: { opening: "A program administrator", inside: "a program administrator" },
};
type Position = keyof typeof POSITION_NAMES;

/**
 * Why someone may not newly lead a program, or null when they may: a leader is in
 * an ACTIVE household membership and holds a background-check clearance valid at the
 * start of the program's membership year (`threshold`, null while the Board has set
 * no interval). Age is checked separately. The server check and the leader picker both
 * read this, so they cannot disagree.
 */
export function leaderIneligibilityReason(isActiveMember: boolean, standing: CheckStanding, threshold: Date | null, position: Position = "leader"): string | null {
    const { opening, inside } = POSITION_NAMES[position];
    if (!threshold) return `The Board must set the background-check interval before ${inside} can be named`;
    if (!isActiveMember) return `${opening} must be in an active Treehouse Membership`;
    if (standing !== "CLEARED") return `${opening} must have a current background-check clearance`;
    return null;
}

/** leaderIneligibilityReason for one person leading a program of membership year `year`, read from the database. */
export async function programLeaderIneligibility(personId: number, person: { lastBackgroundCheck: Date | null }, year: number): Promise<string | null> {
    const threshold = await checkValidFor(year);
    const reviews = (await loadCheckReviews(prisma, [personId])).get(personId) ?? [];
    return leaderIneligibilityReason(await isActiveOrgMember(personId), checkStanding(person.lastBackgroundCheck, reviews, threshold), threshold);
}

/**
 * leaderIneligibilityReason for one person administering a program of membership year
 * `year`. Program leaders appoint administrators, so the check date alone decides and
 * the answer never reveals a review the Board has not decided.
 */
export async function administratorIneligibility(personId: number, person: { lastBackgroundCheck: Date | null }, year: number): Promise<string | null> {
    const threshold = await checkValidFor(year);
    return leaderIneligibilityReason(await isActiveOrgMember(personId), checkStanding(person.lastBackgroundCheck, [], threshold), threshold, "administrator");
}

/** Why nobody may name themself or their household as a program's leader; the leader picker and the server's refusals share it. */
export const OWN_HOUSEHOLD_LEADER = "You cannot make yourself or a member of your household a program lead";

export const LEADER_NEEDS_EMAIL = "A program leader needs an email on file. Add one first.";
export const LEADER_EMAIL_REQUIRED = "This person leads a program, so their email can't be removed. Name another leader first.";

/** True for an email value that leaves the person with no address: null, or blank. */
export function isBlankEmail(email: unknown): boolean {
    return email === null || (typeof email === "string" && email.trim() === "");
}

/** Leader notices go by email, so a person with none on file may not be newly named a program's leader. */
export function leaderEmailRefusal(person: { email: string | null }): string | null {
    return isBlankEmail(person.email) ? LEADER_NEEDS_EMAIL : null;
}

/** Whether any of `personIds` leads a program that hasn't finished. */
export async function leadsUnfinishedProgram(db: DbClient, personIds: readonly number[]): Promise<boolean> {
    if (!personIds.length) return false;
    return await db.program.count({ where: { leadMentorId: { in: [...personIds] }, phase: { not: "FINISHED" } } }) > 0;
}

/**
 * Why a save that writes `email` (undefined when the save leaves it alone) over `stored`
 * must be refused, or null: a sitting leader of an unfinished program keeps the address they have.
 */
export async function leaderEmailClearRefusal(db: DbClient, personId: number, email: unknown, stored: string | null): Promise<string | null> {
    if (email === undefined || !isBlankEmail(email) || isBlankEmail(stored)) return null;
    return await leadsUnfinishedProgram(db, [personId]) ? LEADER_EMAIL_REQUIRED : null;
}

/**
 * leaderIneligibilityReason for each of `people` in a program of membership year `year`,
 * keyed by id, in two queries. An administrator is judged on the check date alone, as in
 * `administratorIneligibility`.
 */
export async function leaderIneligibilities(
    db: DbClient,
    people: readonly { id: number; isMember: boolean; lastBackgroundCheck: Date | null }[],
    year: number | null,
    position: Position,
): Promise<Map<number, string | null>> {
    if (!people.length) return new Map();
    const [threshold, reviews] = await Promise.all([checkValidFor(year, db), position === "leader" ? loadCheckReviews(db, people.map((p) => p.id)) : new Map<number, CheckReviewFacts[]>()]);
    return new Map(people.map((p) => [p.id, leaderIneligibilityReason(p.isMember, checkStanding(p.lastBackgroundCheck, reviews.get(p.id) ?? [], threshold), threshold, position)]));
}
