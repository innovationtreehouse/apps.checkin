import type { Prisma } from "@/generated/prisma/client";
import prisma from "@/lib/prisma";
import type { TxClient } from "@/lib/db-client";
import { lockOrgMembershipRows, lockPersonRows, lockProcessRows } from "@/lib/lockOrder";

/** The rows one heal transaction takes: a household's together, a person's together, or one row alone. */
export type HealOwner = { orgMembershipId: number | null; personId: number | null; processIds: number[] };

/** Groups the process rows by the owner whose transaction heals them. */
export async function healOwners(processIds: readonly number[]): Promise<HealOwner[]> {
    const rows = await prisma.orgMembershipProcess.findMany({
        where: { id: { in: [...new Set(processIds)] } },
        select: { id: true, orgMembershipId: true, subjectPersonId: true },
        orderBy: { id: "asc" },
    });
    const owners = new Map<string, HealOwner>();
    for (const row of rows) {
        const key = row.orgMembershipId !== null ? `m${row.orgMembershipId}` : row.subjectPersonId !== null ? `p${row.subjectPersonId}` : `r${row.id}`;
        const owner = owners.get(key) ?? { orgMembershipId: row.orgMembershipId, personId: row.orgMembershipId === null ? row.subjectPersonId : null, processIds: [] };
        owner.processIds.push(row.id);
        owners.set(key, owner);
    }
    return [...owners.values()];
}

/**
 * Locks the owner's rows in lib/lockOrder.ts's order: its membership or person row, then
 * every process row it owns. Returns those rows' ids and the filter that finds them.
 */
export async function lockHealOwner(tx: TxClient, owner: HealOwner): Promise<{ ids: number[]; where: Prisma.OrgMembershipProcessWhereInput }> {
    let where: Prisma.OrgMembershipProcessWhereInput = { id: { in: owner.processIds } };
    if (owner.orgMembershipId !== null) {
        where = { orgMembershipId: owner.orgMembershipId };
        await lockOrgMembershipRows(tx, [owner.orgMembershipId]);
    } else if (owner.personId !== null) {
        where = { subjectPersonId: owner.personId, orgMembershipId: null };
        await lockPersonRows(tx, [owner.personId]);
    }
    const ids = (await tx.orgMembershipProcess.findMany({ where, select: { id: true }, orderBy: { id: "asc" } })).map((r) => r.id);
    await lockProcessRows(tx, ids);
    return { ids, where };
}
