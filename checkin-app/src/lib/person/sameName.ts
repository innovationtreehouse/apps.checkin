import { orgToday } from "@/lib/appSettings";
import type { DbClient } from "@/lib/db-client";
import { normalizeName } from "@/lib/emergencyContacts/identity";
import { IN_LIVE_HOUSEHOLD } from "@/lib/household/archived";
import { isKnownAdult } from "@/lib/programAge";

/** Live people whose whole name is `name`, ignoring case and extra spaces, oldest record first. */
export async function peopleNamed(db: DbClient, name: string) {
    const wanted = normalizeName(name);
    if (!wanted) return [];
    // The query finds names holding every word; the comparison below decides.
    const candidates = await db.person.findMany({
        where: { ...IN_LIVE_HOUSEHOLD, AND: wanted.split(" ").map((word) => ({ name: { contains: word, mode: "insensitive" as const } })) },
        select: { id: true, name: true, email: true, dateOfBirth: true, isDeclaredAdult: true, ageToCome: true, household: { select: { name: true } } },
        orderBy: { id: "asc" },
    });
    return candidates.filter((p) => normalizeName(p.name) === wanted);
}

/** The known adults among `peopleNamed`: the people a reimbursee search offers. */
export async function adultsNamed(db: DbClient, name: string): Promise<{ id: number; name: string }[]> {
    const [people, today] = await Promise.all([peopleNamed(db, name), orgToday()]);
    return people.filter((p) => isKnownAdult(p, today)).map((p) => ({ id: p.id, name: p.name }));
}
