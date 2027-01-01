import { resolveActorHouseholdId } from "@/lib/conflictOfInterest";
import type { DbClient } from "@/lib/db-client";

/**
 * The processes of the viewer's own household: `reviews`, the check reviews about
 * someone living in it or that it asked for, and `all`, those and its applications.
 *
 * Nobody reads a reviewer's decision about their own household, so the Board's lists
 * leave these out whatever state they are in: a row that is missing says nothing.
 */
export async function ownHouseholdProcesses(db: DbClient, viewerId: unknown): Promise<{ householdId: number | null; reviews: number[]; all: number[] }> {
    const householdId = await resolveActorHouseholdId(db, viewerId);
    if (householdId === null) return { householdId, reviews: [], all: [] };
    const rows = await db.orgMembershipProcess.findMany({
        where: { OR: [{ subjectPerson: { householdId } }, { requestedForHouseholdId: householdId }, { orgMembership: { householdId } }] },
        select: { id: true, kind: true },
    });
    return { householdId, reviews: rows.filter((r) => r.kind === "PERSON_BG").map((r) => r.id), all: rows.map((r) => r.id) };
}
