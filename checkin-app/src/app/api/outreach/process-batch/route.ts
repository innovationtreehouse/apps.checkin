import { NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { withAuth } from "@/lib/auth";
import { apiError } from "@/lib/api-response";
import { deliverOutbox, enqueueKeyed } from "@/lib/emailOutbox";
import { outreachCtx, OUTREACH_KEY, resolveBoundary, BoundaryNotSetError, type EmailType } from "@/lib/outreach/render";
import { outreachOutboxKey } from "@/lib/outreach/outbox";
import { outreachAudienceAt } from "@/lib/outreach/recipients";
import type { Prisma } from "@/generated/prisma/client";
import type { BusinessRole } from "@/types/auth";

export const dynamic = "force-dynamic";

const ROLES: BusinessRole[] = ["isBoardMember", "isSysadmin", "isOperations"];
const BATCH_SIZE = 40; // within the spec's ~25-50/round

type Skip = "skipped_denied" | "skipped_not_member" | "skipped_not_audience";

/** The recipient's name, or why the item is skipped: outreach is member-only at send too, and the snapshot may predate a denial, an archive, a revocation, a note, a renewal or a change of lead. */
async function recipient(personId: number, audience: Prisma.PersonWhereInput): Promise<{ name: string } | { skip: Skip }> {
    const person = await prisma.person.findUnique({
        where: { id: personId },
        select: { name: true, household: { select: { orgMembership: { select: { status: true } } } } },
    });
    const membershipStatus = person?.household?.orgMembership?.status;
    if (!person?.household || membershipStatus === "DENIED") return { skip: "skipped_denied" };
    if (membershipStatus !== "ACTIVE") return { skip: "skipped_not_member" };
    if ((await prisma.person.count({ where: { AND: [{ id: personId }, audience] } })) === 0) return { skip: "skipped_not_audience" };
    return { name: person.name };
}

/**
 * POST /api/outreach/process-batch — drain one batch of a BulkSend's `queued` items. The
 * browser calls this in a loop until `remaining` is 0 (see the send panel).
 *
 * An item that fails a send-time check is marked skipped. Otherwise one transaction claims it
 * (queued → "sending", guarded, so two overlapping calls never both take it) and writes its
 * message to the email outbox under the item's own key; the send runs after commit. From then
 * on the outbox row is the item's state: a failed or cut-off send is a stuck item on the
 * Problems list, retried or dismissed there.
 */
export const POST = withAuth({ roles: ROLES }, async (req) => {
    let body: { bulkSendId?: number } = {};
    try {
        body = await req.json();
    } catch {
        // empty body is fine — falls back to the current in-flight send below
    }

    const bulkSend = body.bulkSendId
        ? await prisma.bulkSend.findUnique({ where: { id: body.bulkSendId } })
        : await prisma.bulkSend.findFirst({ where: { completedAt: null }, orderBy: { id: "desc" } });
    if (!bulkSend || bulkSend.completedAt) return apiError("No in-flight send.", 404);

    const now = new Date();
    let boundary;
    try {
        boundary = await resolveBoundary(now);
    } catch (e) {
        if (e instanceof BoundaryNotSetError) return apiError(e.message, 400);
        throw e;
    }
    const key = OUTREACH_KEY[bulkSend.emailType as EmailType];
    const audience = await outreachAudienceAt(bulkSend.emailType as EmailType, now);

    const candidates = await prisma.bulkSendItem.findMany({
        where: { bulkSendId: bulkSend.id, status: "queued" },
        orderBy: { id: "asc" },
        take: BATCH_SIZE,
    });

    let processed = 0;
    for (const item of candidates) {
        const to = await recipient(item.personId, audience);
        if ("skip" in to) {
            await prisma.bulkSendItem.updateMany({ where: { id: item.id, status: "queued" }, data: { status: to.skip } });
            continue;
        }
        const outboxId = await prisma.$transaction(async (tx) => {
            const claim = await tx.bulkSendItem.updateMany({ where: { id: item.id, status: "queued" }, data: { status: "sending" } });
            if (claim.count === 0) return null;
            return enqueueKeyed(tx, {
                key,
                to: item.email,
                ctx: outreachCtx(to.name, boundary),
                about: `to ${to.name}`,
                idempotencyKey: outreachOutboxKey(item.id),
            });
        });
        if (outboxId === null) continue;
        await deliverOutbox([outboxId]);
        processed++;
    }

    const remaining = await prisma.bulkSendItem.count({ where: { bulkSendId: bulkSend.id, status: "queued" } });
    if (remaining === 0) {
        await prisma.bulkSend.update({ where: { id: bulkSend.id }, data: { completedAt: new Date() } });
    }

    return NextResponse.json({ bulkSendId: bulkSend.id, processed, remaining });
});
