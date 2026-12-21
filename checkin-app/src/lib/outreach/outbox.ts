import prisma from "@/lib/prisma";
import { BulkSendItemStatus, type Prisma } from "@/generated/prisma/client";
import { outreachAudienceAt } from "@/lib/outreach/recipients";
import type { EmailType } from "@/lib/outreach/render";

/** The outbox key of an outreach item's message: one per item, so the message is written and sent once. */
export const outreachOutboxKey = (itemId: number): string => `outreach-item-${itemId}`;

const OUTREACH_KEY = /^outreach-item-(\d+)$/;

export type OutreachSkip = Extract<BulkSendItemStatus, `skipped_${string}`>;

const NOT_OWED: Record<OutreachSkip, string> = {
    skipped_denied: "The household was denied",
    skipped_not_member: "The household is no longer a Treehouse Member",
    skipped_not_audience: "The recipient has left this send's audience",
};

/**
 * The recipient's name, or why the item is skipped: outreach is member-only at send too, and the
 * snapshot may predate a denial, an archive, a revocation, a note, a renewal or a change of lead.
 */
export async function outreachRecipient(personId: number, audience: Prisma.PersonWhereInput): Promise<{ name: string } | { skip: OutreachSkip }> {
    const person = await prisma.person.findUnique({
        where: { id: personId },
        select: { name: true, household: { select: { orgMembership: { select: { status: true } } } } },
    });
    const membershipStatus = person?.household?.orgMembership?.status;
    if (!person?.household || membershipStatus === "DENIED") return { skip: BulkSendItemStatus.skipped_denied };
    if (membershipStatus !== "ACTIVE") return { skip: BulkSendItemStatus.skipped_not_member };
    if ((await prisma.person.count({ where: { AND: [{ id: personId }, audience] } })) === 0) return { skip: BulkSendItemStatus.skipped_not_audience };
    return { name: person.name };
}

/**
 * Why the outbox email `outboxId` is no longer owed, when it is an outreach message whose recipient
 * now fails the send-time checks; null for any other email, or one still owed.
 */
export async function outreachNotOwed(outboxId: string, now = new Date()): Promise<string | null> {
    const id = Number(outboxId);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    const row = await prisma.emailOutbox.findUnique({ where: { id }, select: { idempotencyKey: true } });
    const itemId = row && OUTREACH_KEY.exec(row.idempotencyKey)?.[1];
    if (!itemId) return null;
    const item = await prisma.bulkSendItem.findUnique({
        where: { id: Number(itemId) },
        select: { personId: true, bulkSend: { select: { emailType: true } } },
    });
    if (!item) return null;
    const to = await outreachRecipient(item.personId, await outreachAudienceAt(item.bulkSend.emailType as EmailType, now));
    return "skip" in to ? NOT_OWED[to.skip] : null;
}
