/**
 * Every write of the household a person is in, one command per move: a person
 * created in a household, moved to another, or deleted. Each writes through
 * {@link people}, the one writer of `Person.householdId`. The caller owns the
 * transaction, the audit row and every follow-on, and the locks for a create or a move.
 */
import { ServiceError } from "@checkin/component-kit";
import type { Prisma } from "@/generated/prisma/client";
import { type DbClient, isRootClient, type TxClient } from "@/lib/db-client";
import { lockHouseholdRows } from "@/lib/household/archiveGuard";
import { householdLeadsWhere } from "@/lib/household/leads";
import { ownedDelegate } from "@/lib/lifecycle/machine";
import { mintPersonId } from "@/lib/person/mintId";

/** The one writer of a person's household. */
const people = (tx: TxClient) => ownedDelegate(tx, "Person");

/** A new person's columns, without the id the command mints, the household it places them in, or a check date. */
export type NewPersonData = Omit<Prisma.PersonUncheckedCreateInput, "id" | "householdId" | "lastBackgroundCheck">;

/** Creates a person in household `householdId`, which must exist, with a minted id. */
export async function createPersonInHousehold(tx: TxClient, householdId: number, data: NewPersonData) {
    return people(tx).create({ data: { ...data, id: await mintPersonId(tx), householdId } });
}

/** {@link createPersonInHousehold}, returning the columns `select` names. */
export async function createPersonInHouseholdSelecting<S extends Prisma.PersonSelect>(
    tx: TxClient,
    householdId: number,
    data: NewPersonData,
    select: S & Prisma.StrictArgs<S, Prisma.PersonSelect>,
): Promise<Prisma.PersonGetPayload<{ select: S }>> {
    const columns: Prisma.PersonSelect = select;
    return people(tx).create({ data: { ...data, id: await mintPersonId(tx), householdId }, select: columns }) as Prisma.PrismaPromise<Prisma.PersonGetPayload<{ select: S }>>;
}

/**
 * Moves person `personId` from household `from` to `to`, only while they are still
 * in `from`. A person who changes household stops leading. Returns the rows moved:
 * 0 when they have left `from` or are gone.
 */
export async function moveToHousehold(tx: TxClient, personId: number, from: number, to: number): Promise<number> {
    const { count } = await people(tx).updateMany({
        where: { id: personId, householdId: from },
        data: { householdId: to, ...(from !== to ? { isHouseholdLead: false } : {}) },
    });
    return count;
}

export const LEADERLESS_DELETE_REFUSAL = "This person is the only lead of a household that still has other members. Make someone else its lead first.";

/** Thrown when deleting a person would leave their household with members but no lead. */
export class LeaderlessDeleteError extends ServiceError {
    constructor() {
        super(409, LEADERLESS_DELETE_REFUSAL, "leaderless_household");
    }
}

/**
 * Deletes person `personId`, which takes them out of their household. Refuses, and
 * rolls the delete back, when they were a lead and the household is left with
 * members but no lead.
 */
export async function deletePerson(db: DbClient, personId: number): Promise<void> {
    // Joins the caller's transaction as is, so a caller's rollback covers the delete; a root client gets its own.
    const run = (fn: (tx: TxClient) => Promise<void>) => isRootClient(db) ? db.$transaction(fn) : fn(db);
    await run(async (tx) => {
        const person = await tx.person.findUnique({ where: { id: personId }, select: { householdId: true } });
        if (person) await lockHouseholdRows(tx, [person.householdId]);
        const { householdId, isHouseholdLead } = await people(tx).delete({ where: { id: personId }, select: { householdId: true, isHouseholdLead: true } });
        if (!isHouseholdLead) return;
        const membersLeft = await tx.person.count({ where: { householdId } });
        if (membersLeft > 0 && await tx.person.count({ where: householdLeadsWhere(householdId) }) === 0) {
            throw new LeaderlessDeleteError();
        }
    });
}
