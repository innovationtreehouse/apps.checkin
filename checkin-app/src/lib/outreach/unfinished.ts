import prisma from "@/lib/prisma";
import { BulkSendItemStatus } from "@/generated/prisma/client";
import { outreachOutboxKey } from "@/lib/outreach/outbox";

/** How long a send must sit without a batch before the Board is reminded it is unfinished. */
export const UNFINISHED_IDLE_MS = 15 * 60 * 1000;

export type UnfinishedSends = { left: number; total: number };

/**
 * Items still queued across unfinished sends idle for UNFINISHED_IDLE_MS, or null when none.
 * A send's last activity is the newer of its `startedAt` and the outbox `createdAt` of its
 * highest-id handed-over item: batches drain in id order, so that row is the latest one written.
 */
export async function unfinishedSends(now = new Date()): Promise<UnfinishedSends | null> {
    const cutoff = now.getTime() - UNFINISHED_IDLE_MS;
    const open = await prisma.bulkSend.findMany({ where: { completedAt: null, items: { some: { status: BulkSendItemStatus.queued } } }, select: { id: true, startedAt: true } });
    let left = 0;
    let total = 0;
    for (const send of open) {
        if (send.startedAt.getTime() > cutoff) continue;
        const lastHanded = await prisma.bulkSendItem.findFirst({ where: { bulkSendId: send.id, status: BulkSendItemStatus.sending }, orderBy: { id: "desc" }, select: { id: true } });
        const lastRow = lastHanded
            ? await prisma.emailOutbox.findUnique({ where: { idempotencyKey: outreachOutboxKey(lastHanded.id) }, select: { createdAt: true } })
            : null;
        if (lastRow && lastRow.createdAt.getTime() > cutoff) continue;
        const [queued, all] = await Promise.all([
            prisma.bulkSendItem.count({ where: { bulkSendId: send.id, status: BulkSendItemStatus.queued } }),
            prisma.bulkSendItem.count({ where: { bulkSendId: send.id } }),
        ]);
        left += queued;
        total += all;
    }
    return total > 0 ? { left, total } : null;
}
