/**
 * Every write of the household a person is in, one command per move: a person
 * created in a household, moved to another, or deleted. Each writes through
 * {@link people}, the one writer of `Person.householdId`. The caller owns the
 * locks, the transaction, the audit row and every follow-on.
 */
import type { Prisma } from "@/generated/prisma/client";
import type { DbClient, TxClient } from "@/lib/db-client";
import { ownedDelegate } from "@/lib/lifecycle/machine";
import { mintPersonId } from "@/lib/person/mintId";

/** The one writer of a person's household. */
const people = (db: DbClient) => ownedDelegate(db, "Person");

/** A new person's columns, without the id the command mints, the household it places them in, or a check date. */
export type NewPersonData = Omit<Prisma.PersonUncheckedCreateInput, "id" | "householdId" | "lastBackgroundCheck">;

/** Creates a person in household `householdId`, which must exist, with a minted id. */
export async function createPersonInHousehold(tx: TxClient, householdId: number, data: NewPersonData) {
    return people(tx).create({ data: { ...data, id: await mintPersonId(tx), householdId } });
}

/** {@link createPersonInHousehold}, returning the columns `select` names. */
export async function createPersonInHouseholdSelecting<S extends Prisma.PersonSelect>(tx: TxClient, householdId: number, data: NewPersonData, select: S) {
    return people(tx).create({ data: { ...data, id: await mintPersonId(tx), householdId }, select });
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

/** Runs after a person is deleted, on the delete's client. No rule acts on it yet. */
async function afterPersonDeleted(): Promise<void> {}

/** Deletes person `personId`, which takes them out of their household. */
export async function deletePerson(db: DbClient, personId: number): Promise<void> {
    await people(db).delete({ where: { id: personId } });
    await afterPersonDeleted();
}
