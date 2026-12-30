const mockSendEmail = jest.fn();
jest.mock('@/lib/email', () => ({ sendEmail: jest.fn() }));
// The outbox stand-in renders the copy as the outbox would and records it as sent.
jest.mock('@/lib/emailOutbox', () => ({
    postKeyed: async (email: KeyedEmail<TemplateKey>) => {
        const { renderTemplated } = jest.requireActual('@/lib/email-templates/send');
        const { subject, html } = await renderTemplated(jest.requireMock('@/lib/prisma').default, email.key, email.ctx, email.appendix);
        return mockSendEmail(email.to, subject, html, email);
    },
}));
jest.mock('@/lib/prisma', () => ({ __esModule: true, default: { emailTemplate: { findUnique: async () => null } } }));
jest.mock('@/lib/config', () => ({ config: { baseUrl: () => 'https://app.example.org' } }));

import type { MailAcknowledgement } from '@checkin/receipt';
import type { TemplateKey } from '@/lib/email-templates/registry';
import type { KeyedEmail } from '@/lib/emailOutbox';
import { postMailReply } from '../mailReply';

const sendMailReply = (a: MailAcknowledgement, mailbox: string | undefined) => postMailReply(a, mailbox, 'receipt-mail-m1.senderSentAt');

const ack = (over: Partial<MailAcknowledgement> = {}): MailAcknowledgement => ({
    to: 'pat@example.org',
    mine: true,
    creditedName: 'Pat Smith',
    senderAddress: 'pat@example.org',
    receiptIds: ['r-1'],
    receivedAt: new Date('2026-10-27T12:00:00Z'),
    refused: [],
    unprocessed: false,
    noticeId: 'm1.senderSentAt',
    ...over,
});

beforeEach(() => mockSendEmail.mockReset().mockResolvedValue(undefined));

const htmlFor = async (over: Partial<MailAcknowledgement> = {}): Promise<string> => {
    await sendMailReply(ack(over), undefined);
    return mockSendEmail.mock.calls[0][2];
};

describe('refused files', () => {
    const refused = [{ file: '<i>big</i>.pdf', reason: 'too_large' as const }];
    const alone = { receiptIds: [], mine: false, creditedName: null, refused };

    it('says only what was refused and why when there is no receipt', async () => {
        const html = await htmlFor(alone);
        expect(html).toContain('&lt;i&gt;big&lt;/i&gt;.pdf');
        expect(html).toContain('10 MB');
        expect(html).not.toContain('/receipts/');
        expect(html).not.toContain('credited');
    });

    it('adds the refused files to an acknowledgement', async () => {
        const html = await htmlFor({ refused });
        expect(html).toContain('href="https://app.example.org/receipts/r-1"');
        expect(html).toContain('10 MB');
    });

    it('uses its own subject only when nothing was accepted', async () => {
        await sendMailReply(ack(alone), undefined);
        await sendMailReply(ack({ refused }), undefined);
        expect(mockSendEmail.mock.calls.map((c) => c[1])).toEqual(['Receipt not accepted', 'Receipt received']);
    });

    it('tells a sender at their cap how many receipts wait and what to do', async () => {
        const html = await htmlFor({ ...alone, refused: [{ file: 'c.pdf', reason: 'sender_cap', waiting: 50 }] });
        expect(html).toContain('c.pdf: you have 50 receipts waiting to be processed. Send more once those are done');
    });

    it('tells a sender a file was lost and to send or upload it again', async () => {
        const html = await htmlFor({ ...alone, refused: [{ file: 'an attachment', reason: 'lost' }] });
        expect(html).toContain('an attachment: we lost our copy of it before we could read it. Please send it again, or upload it');
    });

    it('never treats a file name as a template token', async () => {
        expect(await htmlFor({ ...alone, refused: [{ file: '{{when}}.pdf', reason: 'empty' }] })).toContain('{{when}}.pdf');
    });
});

describe('a message with no receipt', () => {
    it('says some attachments were not processed, asking nothing, when only that is left to tell', async () => {
        const html = await htmlFor({ receiptIds: [], mine: false, creditedName: null, unprocessed: true });
        expect(html).toContain('Some attachments in this email weren');
        expect(html).toContain('t processed; finance has been notified.');
        expect(html).not.toContain('/receipts/upload');
    });

    it('says no receipt was found and how to send one, naming no file', async () => {
        const html = await htmlFor({ receiptIds: [], mine: false, creditedName: null, refused: [{ file: 'your email', reason: 'no_receipt' }] });
        expect(html).toContain('We found no receipt file or receipt text in it.');
        expect(html).not.toContain('no amount');
        expect(html).toContain('https://app.example.org/receipts/upload');
        expect(html).not.toContain('We could not accept these files');
    });

    it('says a text with no amount was not taken as a receipt', async () => {
        const html = await htmlFor({ receiptIds: [], mine: false, creditedName: null, refused: [{ file: 'your email', reason: 'no_amount' }] });
        expect(html).toContain('We found text in it but no amount, so we did not take it as a receipt.');
        expect(html).toContain('https://app.example.org/receipts/upload');
        expect(html).not.toContain('We could not accept these files');
    });
});

describe('the acknowledgement body', () => {
    it("tells the credited sender it is theirs, links it, and says how to say 'not me'", async () => {
        const html = await htmlFor();
        expect(html).toContain('a receipt you emailed on October 27, 2026');
        expect(html).toContain('href="https://app.example.org/receipts/r-1"');
        expect(html).toContain('Not yours? Discard it there');
    });

    it('links the receipts page and lists each receipt when a copy names several', async () => {
        const html = await htmlFor({ receiptIds: ['r-1', 'r-2'] });
        expect(html).toContain('href="https://app.example.org/receipts"');
        expect(html).toContain('This email made 2 receipts:');
        expect(html).toContain('https://app.example.org/receipts/r-2');
    });

    it('names the sending address to a credited person who did not send it', async () => {
        expect(await htmlFor({ to: 'bob@example.org', senderAddress: 'helper@example.org' })).toContain('emailed from helper@example.org');
    });

    it('names nobody and links nothing on a sender copy for someone else', async () => {
        const html = await htmlFor({ to: 'helper@example.org', senderAddress: 'helper@example.org', mine: false, creditedName: null });
        expect(html).toContain('credited to a Treehouse member');
        expect(html).not.toContain('/receipts/');
        expect(html).toContain('If you did not send this email, reply');
    });

    it('escapes names and addresses', async () => {
        const html = await htmlFor({ creditedName: '<b>x</b>', to: 'bob@example.org', senderAddress: '"<i>"@example.org' });
        expect(html).not.toMatch(/<b>|<i>/);
    });
});

describe('postMailReply', () => {
    it('hands it over as an automatic reply, under the key given', async () => {
        await sendMailReply(ack(), 'receipts@example.org');
        expect(mockSendEmail).toHaveBeenCalledWith('pat@example.org', 'Receipt received', expect.any(String), expect.objectContaining({
            headers: expect.objectContaining({ 'Auto-Submitted': 'auto-replied' }),
            idempotencyKey: 'receipt-mail-m1.senderSentAt',
        }));
    });

    it('names the notice in its Message-ID, on the receipt mailbox domain, so intake knows a reply to it', async () => {
        await sendMailReply(ack(), 'receipts@example.org');
        expect(mockSendEmail.mock.calls[0][3].headers).toEqual({ 'Auto-Submitted': 'auto-replied', 'Message-ID': '<receipt-notice.m1.senderSentAt@example.org>' });
    });

    it('names the email on the Problems list by when it was received, not by its sender', async () => {
        await sendMailReply(ack(), undefined);
        expect(mockSendEmail.mock.calls[0][3].about).toBe('for the email received October 27, 2026');
    });

    it('rejects when the outbox write fails', async () => {
        mockSendEmail.mockRejectedValue(new Error('db down'));
        await expect(sendMailReply(ack(), undefined)).rejects.toThrow('db down');
    });

    it('never mails the receipt mailbox itself', async () => {
        await sendMailReply(ack({ to: 'Receipts@example.org' }), 'receipts@example.org');
        expect(mockSendEmail).not.toHaveBeenCalled();
    });
});
