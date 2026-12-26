import type { Db } from "../db/index";
import type { ReceiveQueueRepository } from "../repositories/receiveQueueRepository";
import type { ReceiveQueue } from "../db/schema";
import { applyQtyChangeIn, loggedQuantity } from "./inventoryService";
import { receivingGtin13 } from "./provisionalItemService";
import { ServiceError } from "@checkin/component-kit";

/** The receipt's own quantity and factor for a queued line, with the count a person chose for it. */
function receiptFigures(item: ReceiveQueue) {
  return {
    quantity: item.receiptQuantity ?? item.quantity,
    conversionFactor: item.receiptFactor ?? item.conversionFactor,
    stockCount: item.stockCount,
  };
}

export function createReceiveQueueService({
  receiveQueueRepo,
  db,
}: {
  receiveQueueRepo: ReceiveQueueRepository;
  db: Db;
}) {
  /** The error for a line the conditional claim missed: 404 if it is not this org's, else 409. */
  async function notOpen(id: number, orgId: string): Promise<never> {
    const item = await receiveQueueRepo.findOne(id, orgId);
    if (!item) throw new ServiceError(404, "Receive queue item not found");
    throw new ServiceError(409, item.cancelledAt ? "Receive queue item was cancelled" : "Receive queue item was already fulfilled");
  }

  return {
    async listQueue(orgId: string, includeClosed = false) {
      const rows = await receiveQueueRepo.findManyByOrg(orgId);
      return includeClosed ? rows : rows.filter((r) => r.fulfilledAt === null && r.cancelledAt === null);
    },

    /** Open lines: neither fulfilled nor cancelled. */
    async countOpen(orgId: string): Promise<number> {
      return db.receiveQueue.count({ where: { orgId, fulfilledAt: null, cancelledAt: null } });
    },

    /** Open lines per receipt, in one query; a receipt with none is left out. */
    async openBackordersByReceipt(orgId: string, receiptIds: string[]): Promise<Map<string, number>> {
      if (receiptIds.length === 0) return new Map();
      const rows = await db.receiveQueue.groupBy({
        by: ["receiptId"],
        where: { orgId, receiptId: { in: receiptIds }, fulfilledAt: null, cancelledAt: null },
        _count: { _all: true },
      });
      return new Map(rows.map((r) => [r.receiptId, r._count._all]));
    },

    /**
     * Receive a queued line into stock. The open→fulfilled claim and the stock add commit in one
     * transaction, and the claim is conditional, so two concurrent fulfils add the stock once.
     */
    async fulfill(id: number, orgId: string, userId: number, username?: string) {
      const open = { id, orgId, fulfilledAt: null, cancelledAt: null };
      return db.$transaction(async (tx) => {
        const claimed = await tx.receiveQueue.updateMany({ where: open, data: { fulfilledAt: new Date() } });
        if (claimed.count === 0) await notOpen(id, orgId);
        const item = await tx.receiveQueue.findUniqueOrThrow({ where: { id } });
        const { quantity, conversionFactor, stockCount } = receiptFigures(item);

        await applyQtyChangeIn(tx, orgId, await receivingGtin13(tx, orgId, item.gtin13), quantity, {
          userId,
          username,
          changeType: "received",
          receiptId: item.receiptId,
          conversionFactor,
          conversionVersion: item.conversionVersion,
          stockCount,
        });
        return item;
      });
    },

    /** Withdraw an open line. The row stays, stamped with who cancelled it and why, and the inventory log records it. */
    async cancel(id: number, orgId: string, userId: number, reason: string, username?: string) {
      const cancelReason = reason.trim();
      if (!cancelReason) throw new ServiceError(400, "A reason is required to cancel a backorder");
      const now = new Date();
      await db.$transaction(async (tx) => {
        const cancelled = await tx.receiveQueue.updateMany({
          where: { id, orgId, fulfilledAt: null, cancelledAt: null },
          data: { cancelledAt: now, cancelledBy: userId, cancelledByUsername: username ?? null, cancelReason },
        });
        if (cancelled.count === 0) await notOpen(id, orgId);
        const item = await tx.receiveQueue.findUniqueOrThrow({ where: { id } });
        const { quantity, conversionFactor, stockCount } = receiptFigures(item);
        await tx.inventoryLog.create({
          data: {
            orgId, userId, username: username ?? null, changedAt: now, changeType: "manual",
            gtin13: item.gtin13, fieldChanged: "receiveQueue",
            valueBefore: String(quantity), valueAfter: `cancelled: ${cancelReason}`, receiptId: item.receiptId,
            ...loggedQuantity(quantity), conversionFactor, conversionVersion: item.conversionVersion, stockCount,
          },
        });
      });
    },
  };
}

export type ReceiveQueueService = ReturnType<typeof createReceiveQueueService>;
