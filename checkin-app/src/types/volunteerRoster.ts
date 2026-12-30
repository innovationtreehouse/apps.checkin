/**
 * One volunteer roster row. Rows are HOUSEHOLD-grained because `isVolunteerFamily`
 * lives on OrgMembership (one per household) — volunteer status is a property of
 * the family's membership fee, not of a person.
 */
export type VolunteerRowStatus =
    /** Volunteer membership, ACTIVE and not lapsed. */
    | "VOLUNTEER"
    /** Volunteer household part-way through intake or renewal. */
    | "IN_PROGRESS"
    /** Volunteer household whose application a BG reviewer rejected — board-actionable. */
    | "BLOCKED"
    /** Volunteer household with no current membership and no live application. */
    | "INACTIVE"
    /** Designated email with no volunteer membership yet. */
    | "DESIGNATED"
    /** Designated email whose household holds a current full-price membership; the designation only bites at renewal. */
    | "NEXT_RENEWAL"
    /** Volunteer membership the board revoked or denied. */
    | "REVOKED";

/** A VolunteerDesignation backing a roster row. One Remove action per entry. */
export interface VolunteerRowDesignation {
    id: number;
    email: string;
    createdAt: string;
}

export interface VolunteerRow {
    key: string;
    status: VolunteerRowStatus;
    householdId: number | null;
    householdName: string | null;
    leads: string[];
    email: string | null;
    memberSince: string | null;
    /** Every designation resolving to this row — a household can hold several (both parents). */
    designations: VolunteerRowDesignation[];
}
