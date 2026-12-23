import type { DbClient } from "@/lib/db-client";
import { positionRefusal } from "@/lib/person/positionEligibility";
import { trustStatus } from "@/lib/roles";

/**
 * Why this merge would leave the kept record holding a position of trust with no sign-in, or
 * with its household question open, or null. Judged on the record as the merge leaves it: it
 * takes the merged-away side's positions and sign-ins, and keeps its own household question.
 */
export async function positionMergeBlock(db: DbClient, keepId: number, mergeId: number): Promise<string | null> {
    if (!(await trustStatus(db, keepId)).isTrusted && !(await trustStatus(db, mergeId)).isTrusted) return null;
    const { householdJoinPending } = await db.person.findUniqueOrThrow({ where: { id: keepId }, select: { householdJoinPending: true } });
    const accounts = await db.account.count({ where: { userId: { in: [keepId, mergeId] } } });
    const refusal = positionRefusal({ householdJoinPending, _count: { accounts } });
    return refusal && `Cannot merge: the kept record would hold a position of trust. ${refusal}`;
}
