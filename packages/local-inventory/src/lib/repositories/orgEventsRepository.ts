import type { Db } from "../db/index";
import type { InventoryReceivedOrgEvent } from "../db/schema";

export function createOrgEventsRepository(db: Db) {
  return {
    /** Those of `ids` already received (any status). */
    async idsIn(ids: number[]): Promise<number[]> {
      const rows = await db.inventoryReceivedOrgEvent.findMany({ where: { id: { in: ids } }, select: { id: true } });
      return rows.map((r) => r.id);
    },

    async findOne(id: number): Promise<InventoryReceivedOrgEvent | null> {
      return db.inventoryReceivedOrgEvent.findFirst({ where: { id } });
    },

    async exists(id: number): Promise<boolean> {
      const row = await db.inventoryReceivedOrgEvent.findFirst({ where: { id } });
      return row != null;
    },

    async findMany(orgId: string): Promise<InventoryReceivedOrgEvent[]> {
      return db.inventoryReceivedOrgEvent.findMany({
        where: { orgId },
        orderBy: { id: "asc" },
      });
    },
  };
}

export type OrgEventsRepository = ReturnType<typeof createOrgEventsRepository>;
