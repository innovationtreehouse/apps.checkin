import prisma from "@/lib/prisma";
import { personActor, recordAudit } from "@/lib/auditActor";
import { handler, unauthorized } from "@/security/handler";
import { readDraft } from "./draft";

export const dynamic = "force-dynamic";

/**
 * PUT /api/settings/templates/[key] — save the Board's subject/body for one key.
 * A blank field sends its registry default; saving both blank removes the row
 * and answers null. Each save that changes the wording writes an audit row with
 * the wording before and after; null subject and body mean the registry default.
 */
export const PUT = handler<{ key: string }>("PUT /api/settings/templates/[key]", async ({ req, auth, params }) => {
    if (auth.type !== "session") throw unauthorized();
    const actor = personActor(auth.user.id);
    const { key, subject, body } = await readDraft(req, params.key);
    const revert = !subject.trim() && !body.trim();
    return prisma.$transaction(async (tx) => {
        // Serializes saves of one key, so each audit row's before is the wording it replaced.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('EmailTemplate'), hashtext(${key}))`;
        const before = await tx.emailTemplate.findUnique({ where: { key }, select: { subject: true, body: true } });
        const after = revert ? null : { subject, body };
        let row = null;
        if (after) {
            const data = { ...after, updatedBy: auth.user.id };
            row = await tx.emailTemplate.upsert({ where: { key }, create: { key, ...data }, update: data });
        } else {
            await tx.emailTemplate.deleteMany({ where: { key } });
        }
        if (before?.subject !== after?.subject || before?.body !== after?.body) {
            await recordAudit(tx, actor, {
                action: "EDIT",
                tableName: "EmailTemplate",
                // EmailTemplate is keyed by string; the key travels in the data.
                affectedEntityId: 0,
                oldData: { key, subject: before?.subject ?? null, body: before?.body ?? null },
                newData: { key, subject: after?.subject ?? null, body: after?.body ?? null },
            });
        }
        return { EmailTemplate: row };
    });
});
