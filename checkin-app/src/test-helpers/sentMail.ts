import prisma from '@/lib/prisma';
import type { RecordedEmail } from '@/lib/__mocks__/email';

type EmailMock = { __getSentEmails(): RecordedEmail[]; __clearSentEmails(): void };

/**
 * The emails a same-process integration test sent: those the `@/lib/email` mock recorded,
 * then the rows written to the email outbox since the last `clear`. `discard` deletes the
 * outbox rows written since the first `clear`, so none leak to later suites.
 */
export function sentMail(mock: EmailMock) {
    let first: number | null = null;
    let after = 0;
    const lastId = async () => (await prisma.emailOutbox.aggregate({ _max: { id: true } }))._max.id ?? 0;
    return {
        async clear(): Promise<void> {
            mock.__clearSentEmails();
            after = await lastId();
            first ??= after;
        },
        async sent(): Promise<RecordedEmail[]> {
            const rows = await prisma.emailOutbox.findMany({
                where: { id: { gt: after } },
                orderBy: { id: 'asc' },
                select: { recipient: true, subject: true, html: true },
            });
            return [...mock.__getSentEmails(), ...rows.map((r) => ({ to: r.recipient, subject: r.subject, html: r.html }))];
        },
        async discard(): Promise<void> {
            if (first !== null) await prisma.emailOutbox.deleteMany({ where: { id: { gt: first } } });
        },
    };
}
