import { orgToday } from "@/lib/appSettings";
import type { DbClient } from "@/lib/db-client";
import { normalizeName } from "@/lib/emergencyContacts/identity";
import { IN_LIVE_HOUSEHOLD } from "@/lib/household/archived";
import { ageBand } from "@/lib/programAge";

/** Live people whose whole name is `name`, ignoring case and extra spaces, oldest record first; only those in `householdId` when it is given. */
export async function peopleNamed(db: DbClient, name: string, householdId?: number) {
    const wanted = normalizeName(name);
    if (!wanted) return [];
    // The query finds names holding every word; the comparison below decides.
    const candidates = await db.person.findMany({
        where: { ...IN_LIVE_HOUSEHOLD, ...(householdId !== undefined && { householdId }), AND: wanted.split(" ").map((word) => ({ name: { contains: word, mode: "insensitive" as const } })) },
        select: { id: true, name: true, email: true, dateOfBirth: true, isDeclaredAdult: true, ageToCome: true, household: { select: { name: true } } },
        orderBy: { id: "asc" },
    });
    return candidates.filter((p) => normalizeName(p.name) === wanted);
}

/** Those of `peopleNamed` who may be adults. `isAdult` is false when no age is on file; a known child is left out. */
export async function possibleAdultsNamed(db: DbClient, name: string): Promise<{ id: number; name: string; isAdult: boolean }[]> {
    const [people, today] = await Promise.all([peopleNamed(db, name), orgToday()]);
    return people.flatMap((p) => {
        const band = ageBand(p, today);
        return band === "youth" ? [] : [{ id: p.id, name: p.name, isAdult: band === "adult" }];
    });
}
