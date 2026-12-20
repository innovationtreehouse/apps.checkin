import type { Db } from "../db";

export function createOrgEventsRepository(db: Db) {
  return {
    /** Those of `ids` already received (any status). */
    async idsIn(ids: number[]): Promise<number[]> {
      const rows = await db.expenseReceivedOrgEvent.findMany({ where: { id: { in: ids } }, select: { id: true } });
      return rows.map((r) => r.id);
    },
  };
}

export type OrgEventsRepository = ReturnType<typeof createOrgEventsRepository>;
