import type { TxClient } from "@/lib/db-client";
import { lockLiveHouseholds } from "@/lib/household/archiveGuard";
import { householdLeadsWhere } from "@/lib/household/leads";
import { isTreehouseHousehold } from "@/lib/household/treehouseAccount";
import { lockAndFindDeniedHousehold } from "@/lib/membership/householdStatus";
import { type DestinationFacts, type DestinationRefusal, householdJoined, judgeDestination, type SameNameRefusal } from "@/lib/membership/rules/boardDestination";
import type { SelfGrantRefusal } from "@/lib/membership/selfGrantGuard";
import { peopleNamed } from "@/lib/person/sameName";
import { lockBoardRoles } from "@/lib/roles";

type Destination = {
    /** The household the person leaves; null for someone new. */
    from: number | null;
    /** The household they go to; null when it is created for them. */
    to: number | null;
    /** The caller's own-household check, run again under the locks. */
    findSelfGrant: (tx: TxClient) => Promise<SelfGrantRefusal | null>;
};

/**
 * Locks the households the Board adds or moves someone between, and returns why the
 * person may not go there, or null. Throws ArchivedHouseholdError when either is
 * archived. `newName` asks about people who already have that name there; null when the
 * Board has said to go ahead. The caller throws the refusal, so its transaction rolls back.
 */
export function checkBoardDestination(tx: TxClient, destination: Destination & { newName: string | null }): Promise<DestinationRefusal | null>;
export function checkBoardDestination(tx: TxClient, destination: Destination): Promise<Exclude<DestinationRefusal, SameNameRefusal> | null>;
export async function checkBoardDestination(
    tx: TxClient,
    { from, to, findSelfGrant, newName = null }: Destination & { newName?: string | null },
): Promise<DestinationRefusal | null> {
    const households = [from, to].filter((id): id is number => id !== null);
    // The BOARD lock comes first, as a deny takes it, so a deny of either household serializes with this.
    await lockBoardRoles(tx);
    const denied = await lockAndFindDeniedHousehold(tx, households);
    if (denied !== null) return { code: "denied", householdId: denied };
    await lockLiveHouseholds(tx, households);

    // Each fact is read only while nothing before it refuses. All are read under the Household
    // locks: the actor may have joined since the caller's first check, a repeated save sees the
    // person the first one added, and a lead demote takes the same lock, so it can't empty the household.
    const joined = householdJoined(from, to);
    const facts: DestinationFacts = { treehouseAccount: false, selfGrant: null, sameName: [], leaderless: false };
    if (joined !== null) facts.treehouseAccount = await isTreehouseHousehold(tx, joined);
    if (!judgeDestination(facts)) facts.selfGrant = await findSelfGrant(tx);
    if (joined !== null && newName !== null && !judgeDestination(facts)) facts.sameName = await peopleNamed(tx, newName, joined);
    if (joined !== null && !judgeDestination(facts)) facts.leaderless = await tx.person.count({ where: householdLeadsWhere(joined) }) === 0;
    return judgeDestination(facts);
}
