/**
 * Every write of a person's `lastBackgroundCheck`: a review's clearance, a second
 * rejection's end of it, a Board reset that gives an ended date back, and a
 * merge's keeper update, which takes the newer date along with the other columns
 * the merge keeps. Each writes through {@link people}, the one writer of the
 * column. The caller owns the locks, the audit row and every follow-on.
 */
import type { Person } from "@/generated/prisma/client";
import type { TxClient } from "@/lib/db-client";
import { ownedDelegate } from "@/lib/lifecycle/machine";
import type { CalendarDay } from "@/lib/time";

/** The one writer of a person's check date. */
const people = (tx: TxClient) => ownedDelegate(tx, "Person");

/** Records person `personId`'s background check as cleared on `clearedOn`, the org's calendar day. */
export async function recordBackgroundCheck(tx: TxClient, personId: number, clearedOn: CalendarDay): Promise<void> {
    await people(tx).update({ where: { id: personId }, data: { lastBackgroundCheck: clearedOn } });
}

/** Ends person `personId`'s background check: no date is left to count. */
export async function endBackgroundCheck(tx: TxClient, personId: number): Promise<void> {
    await people(tx).update({ where: { id: personId }, data: { lastBackgroundCheck: null } });
}

/** The keeper's columns a merge writes. */
export type KeeperUpdate = Partial<Pick<Person, "name" | "phone" | "dateOfBirth" | "isDeclaredAdult" | "ageToCome" | "image" | "email" | "googleId" | "emailVerified" | "emailUndeliverableAt" | "lastBackgroundCheck" | "lastWaiverSign">>;

/** Writes a merge's keeper update, whose check date is the newer of the two people's. An empty update writes nothing. */
export async function applyKeeperUpdate(tx: TxClient, keepId: number, data: KeeperUpdate): Promise<void> {
    if (Object.keys(data).length === 0) return;
    await people(tx).update({ where: { id: keepId }, data });
}
