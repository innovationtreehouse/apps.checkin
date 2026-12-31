import type { DbClient } from "@/lib/db-client";
import { closeRefusal, openProcess } from "@/lib/membership/lifecycle";
import { capitalize, leadFix, type LeadGap } from "./guard";

/** A merge subject's household, as far as its membership applications go. */
export type ApplicationSubject = {
    id: number;
    household: { id: number; orgMembership: object | null; householdMembers: readonly { id: number }[] } | null;
};

/**
 * Why this merge would leave an open household application with nobody in it, or null.
 * The merged-away record's household keeps its applications, so when that record is its
 * last member the application must be closed first, or the records swapped; one that
 * `closeRefusal` refuses leaves only the swap. `keepGap` is what the kept record's household
 * needs before that record can be merged away. Assigning the kept record to the household
 * doesn't help: the merged-away record would still be its only lead.
 */
export async function applicationMergeBlock(db: DbClient, keepHouseholdId: number | undefined, merge: ApplicationSubject, keepGap: LeadGap | null): Promise<string | null> {
    const { household } = merge;
    if (!household?.orgMembership || household.id === keepHouseholdId) return null;
    if (household.householdMembers.some((m) => m.id !== merge.id)) return null;
    const application = await db.orgMembershipProcess.findFirst({
        where: { ...openProcess.where, orgMembership: { householdId: household.id } },
        select: { id: true, status: true, paidAt: true },
    });
    if (!application) return null;
    const swap = `${keepGap ? `${leadFix(keepGap, "the kept record's household")}, ` : ""}swap which record is kept, then merge.`;
    const wayOn = closeRefusal(application.status, !!application.paidAt)
        ? `As it stands it can't be closed. ${capitalize(swap)}`
        : `Close it on the Applications page first, or ${swap}`;
    return `Cannot merge: the merged-away record is the last member of a household whose membership application #${application.id} is still open. The merge would leave that application with nobody in it. ${wayOn}`;
}
