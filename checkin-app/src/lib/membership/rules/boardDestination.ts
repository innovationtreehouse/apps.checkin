import type { RemoveLeadResult } from "@/lib/household/leads";
import type { SelfGrantRefusal } from "@/lib/membership/selfGrantGuard";

type NamedPerson = { id: number; name: string; email: string | null };

/** What is known of the household the Board puts someone in, read under its lock. */
export type DestinationFacts = {
    /** It belongs to a Treehouse account. */
    treehouseAccount: boolean;
    /** The refusal when it, or the household the person leaves, is the actor's own. */
    selfGrant: SelfGrantRefusal | null;
    /** The people in it with the new person's name. */
    sameName: readonly NamedPerson[];
    /** It has no lead. */
    leaderless: boolean;
};

export type SameNameRefusal = { code: "same_name"; people: readonly NamedPerson[] };

type JudgedRefusal =
    | { code: "treehouse_account" }
    | { code: "own_household"; selfGrant: SelfGrantRefusal }
    | SameNameRefusal
    | { code: "no_lead" };

/** Why the Board may not put someone in a household. */
export type DestinationRefusal = { code: "denied"; householdId: number } | JudgedRefusal;

/**
 * Why nobody may be put in this household, or null. A household with no lead has no
 * members, so nobody is asked about a name and then refused for want of a lead.
 */
export function judgeDestination({ treehouseAccount, selfGrant, sameName, leaderless }: DestinationFacts): JudgedRefusal | null {
    if (treehouseAccount) return { code: "treehouse_account" };
    if (selfGrant) return { code: "own_household", selfGrant };
    if (sameName.length > 0) return { code: "same_name", people: sameName };
    if (leaderless) return { code: "no_lead" };
    return null;
}

/** The household someone joins, or null when they stay where they are or get a new one. */
export function householdJoined(from: number | null, to: number | null): number | null {
    return to === from ? null : to;
}

/**
 * What a person's leaving does to the household they leave, or why they may not go.
 * A last lead goes only when alone there, and the emptied household is archived.
 * `sourceMemberCount` is needed only for a last lead.
 */
export function judgeLeaving(
    demoted: RemoveLeadResult,
    sourceMemberCount: number | null,
): { leadCleared: boolean; archiveSource: boolean } | { refusal: "last_lead" | "last_lead_with_email" } {
    if (demoted.removed) return { leadCleared: true, archiveSource: false };
    if (demoted.reason === "last_lead_with_email") return { refusal: "last_lead_with_email" };
    if (demoted.reason === "not_lead") return { leadCleared: false, archiveSource: false };
    return sourceMemberCount === 1 ? { leadCleared: true, archiveSource: true } : { refusal: "last_lead" };
}
