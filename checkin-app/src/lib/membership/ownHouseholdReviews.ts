import { resolveActorHouseholdId } from "@/lib/conflictOfInterest";
import type { DbClient } from "@/lib/db-client";
import type { Prisma } from "@/generated/prisma/client";

/** What a reviewer's Volunteer Family tick records as its source on the household's membership. */
export const VOLUNTEER_TICK_VIA = "background-check review";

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

/** The audit rows that name none of `processIds`, whichever table they were written for. */
export async function auditRowsNotNaming(db: DbClient, processIds: number[]): Promise<Prisma.AuditLogWhereInput> {
    if (!processIds.length) return {};
    // A membership row's second id is a household's unless a reviewer's tick wrote it, so those are found by their source.
    const ticks = await db.auditLog.findMany({
        where: { tableName: "OrgMembership", secondaryAffectedEntity: { in: processIds }, newData: { path: ["via"], equals: VOLUNTEER_TICK_VIA } },
        select: { id: true },
    });
    return {
        AND: [
            { OR: [{ tableName: { not: "OrgMembershipProcess" } }, { affectedEntityId: { notIn: processIds } }] },
            { OR: [{ tableName: { not: "BackgroundCheckAttestation" } }, { secondaryAffectedEntity: null }, { secondaryAffectedEntity: { notIn: processIds } }] },
            { id: { notIn: ticks.map((t) => t.id) } },
        ],
    };
}
