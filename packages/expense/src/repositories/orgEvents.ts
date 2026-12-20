import type { Db } from "../db";
import type { ExpenseReceivedOrgEvent } from "../db/schema";

export function createOrgEventsRepository(db: Db) {
  return {
    /** Those of `ids` already received (any status). */
    async idsIn(ids: number[]): Promise<number[]> {
      const rows = await db.expenseReceivedOrgEvent.findMany({ where: { id: { in: ids } }, select: { id: true } });
      return rows.map((r) => r.id);
    },

    async findOne(id: number): Promise<ExpenseReceivedOrgEvent | null> {
      return db.expenseReceivedOrgEvent.findFirst({ where: { id } });
    },

    async exists(id: number): Promise<boolean> {
      const row = await db.expenseReceivedOrgEvent.findFirst({ where: { id }, select: { id: true } });
      return row != null;
    },
  };
}

export type OrgEventsRepository = ReturnType<typeof createOrgEventsRepository>;
