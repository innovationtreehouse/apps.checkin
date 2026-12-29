import type { OrgMembershipStatus } from "@/generated/prisma/client";
import type { RoleFlag } from "@/lib/roles";

/**
 * Roles granted only to a Key Volunteer who has signed the current agreement.
 * `KEY_VOLUNTEER` cannot be removed while the person holds any of them.
 */
export const KEY_VOLUNTEER_GATED_FLAGS: readonly RoleFlag[] = ["isBoardMember", "isBackgroundCheckReviewer", "isFinance"];

/**
 * One role change and what decides it. An optional fact is needed only by the
 * changes its comment names; for those, leaving it out refuses the change.
 */
export type RoleChangeFacts = {
    flag: RoleFlag;
    on: boolean;
    /** A person merge carrying the person's existing grant to the record that is kept. */
    move: boolean;
    /** "system" has no authority to check, so only the rules that protect the data apply. */
    actor: "system" | { isBoardMember: boolean; isSysadmin: boolean };
    /** The roles the person holds before the change. */
    held: Record<RoleFlag, boolean>;
    /** Changing Key Volunteer: whether anyone is on the Board. */
    boardExists?: boolean;
    /** Removing Board: how many people hold it, this person included. */
    boardCount?: number;
    /** Granting Board: the person, or null when there is no such person. An archived household reads as null. */
    target?: { household: { orgMembership: { status: OrgMembershipStatus } | null } | null } | null;
    /** Granting a gated role: whether the person's Key Volunteer agreement signature counts. */
    signedAgreement?: boolean;
};

export type RoleChangeRefusal =
    | { reason: "matrix"; message: string }
    | { reason: "last-board-member" | "denied-household" | "agreement-required" | "removal-order" };

/**
 * Whether `actor` may grant or remove KEY_VOLUNTEER: a board member; or a
 * sysadmin while no board member exists, so a new installation can seat its
 * first board.
 */
export function managesKeyVolunteers(actor: { isBoardMember?: boolean; isSysadmin?: boolean }, boardExists: boolean): boolean {
    return !!actor.isBoardMember || (!!actor.isSysadmin && !boardExists);
}

/** Why this role change is refused, or null when it may go ahead. ORDER MATTERS: the first refusal that applies is the answer. */
export function roleChangeRefusal(facts: RoleChangeFacts): RoleChangeRefusal | null {
    const { flag, on, move, actor, held, boardExists = true, boardCount = 0, target, signedAgreement = false } = facts;

    if (actor !== "system") {
        if (!actor.isBoardMember && !actor.isSysadmin) return { reason: "matrix", message: "Forbidden" };
        if (!actor.isBoardMember && flag === "isBoardMember" && !on) {
            return { reason: "matrix", message: "Only board members can remove board membership" };
        }
        if (flag === "isKeyVolunteer" && !managesKeyVolunteers(actor, boardExists)) {
            return { reason: "matrix", message: "Only board members can grant or remove the Key Volunteer role" };
        }
    }

    if (flag === "isBoardMember" && !on && boardCount <= 1) return { reason: "last-board-member" };

    // A denied household holds no authority and its members can't sign in. An archived
    // household reads as null, and its status may be DENIED, so it is refused too.
    if (flag === "isBoardMember" && on && target !== null && (!target?.household || target.household.orgMembership?.status === "DENIED")) {
        return { reason: "denied-household" };
    }

    if (on && !move && KEY_VOLUNTEER_GATED_FLAGS.includes(flag) && !(held.isKeyVolunteer && signedAgreement)) {
        return { reason: "agreement-required" };
    }
    if (flag === "isKeyVolunteer" && !on && KEY_VOLUNTEER_GATED_FLAGS.some((f) => held[f])) return { reason: "removal-order" };

    return null;
}
