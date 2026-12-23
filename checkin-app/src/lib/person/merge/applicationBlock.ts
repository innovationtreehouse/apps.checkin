import type { DbClient } from "@/lib/db-client";
import { openProcess } from "@/lib/membership/lifecycle";

/** A merge subject's household, as far as its membership applications go. */
export type ApplicationSubject = {
    id: number;
    household: { id: number; orgMembership: object | null; householdMembers: readonly { id: number }[] } | null;
};

/**
 * Why this merge would leave an open household application with nobody in it, or null.
 * The merged-away record's household keeps its applications, so when that record is its
 * last member the application must be closed first.
 */
export async function applicationMergeBlock(db: DbClient, keepHouseholdId: number | undefined, merge: ApplicationSubject): Promise<string | null> {
    const { household } = merge;
    if (!household?.orgMembership || household.id === keepHouseholdId) return null;
    if (household.householdMembers.some((m) => m.id !== merge.id)) return null;
    const application = await db.orgMembershipProcess.findFirst({
        where: { ...openProcess.where, orgMembership: { householdId: household.id } },
        select: { id: true },
    });
    return application && `Cannot merge: the merged-away record is the last member of a household whose membership application #${application.id} is still open. The merge would leave that application with nobody in it. Close it on the Applications page first, swap which record is kept, or assign the kept record to that household from the People page, then merge.`;
}
