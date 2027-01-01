const mockSendEmail = jest.fn();
const mockFindFirst = jest.fn();
jest.mock('@/lib/email', () => ({ sendEmail: jest.fn() }));
// The outbox stand-in renders the copy as the outbox would and records it as sent.
jest.mock('@/lib/emailOutbox', () => ({
    postKeyed: async (email: KeyedEmail<TemplateKey>) => {
        const { renderTemplated } = jest.requireActual('@/lib/email-templates/send');
        const { subject, html } = await renderTemplated(jest.requireMock('@/lib/prisma').default, email.key, email.ctx, email.appendix);
        return mockSendEmail(email.to, subject, html, email);
    },
}));
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        emailTemplate: { findUnique: async () => null },
        person: { findFirst: (...args: unknown[]) => mockFindFirst(...args) },
    },
}));
jest.mock('@/lib/config', () => ({ config: { baseUrl: () => 'https://app.example.org' } }));

import { REGISTRY, type TemplateKey } from '@/lib/email-templates/registry';
import type { KeyedEmail } from '@/lib/emailOutbox';
import { postPurchaseOutcome, type OutcomeRecipient, type PurchaseOutcome, type PurchaseOutcomeNotice } from '../purchaseOutcomeMail';

const post = (n: PurchaseOutcomeNotice, to: OutcomeRecipient) => postPurchaseOutcome(n, to, `key-${to}`);

const UPLOADER = 7;
const REIMBURSEE = 9;
const PEOPLE: Record<number, { email: string | null; name: string; notificationSettings: unknown }> = {
    [UPLOADER]: { email: 'pat@example.org', name: 'Pat Uploader', notificationSettings: null },
    [REIMBURSEE]: { email: 'robin@example.org', name: 'Robin Reimbursed', notificationSettings: {} },
};

const notice = (over: Partial<PurchaseOutcomeNotice> = {}): PurchaseOutcomeNotice => ({
    receiptId: 'r-1',
    outcome: 'receipt_rejected',
    uploaderPersonId: UPLOADER,
    reimburseePersonId: REIMBURSEE,
    retailer: 'Hardware Depot',
    receiptDate: '2026-10-27',
    ...over,
});

beforeEach(() => {
    mockSendEmail.mockReset().mockResolvedValue(undefined);
    mockFindFirst.mockReset().mockImplementation(async ({ where }: { where: { id: number } }) => PEOPLE[where.id] ?? null);
});

const sentTo = () => mockSendEmail.mock.calls.map((c) => c[0]);
const html = () => mockSendEmail.mock.calls[0][2] as string;

describe('recipients', () => {
    it('hands the uploader and a different person reimbursed one copy each, under the key given', async () => {
        await post(notice(), 'uploader');
        await post(notice(), 'reimbursee');
        expect(sentTo()).toEqual(['pat@example.org', 'robin@example.org']);
        expect(mockSendEmail.mock.calls.map((c) => c[3].idempotencyKey)).toEqual(['key-uploader', 'key-reimbursee']);
    });

    it('names the copy on the Problems list without naming the person', async () => {
        await post(notice(), 'reimbursee');
        expect(mockSendEmail.mock.calls[0][3].about).toBe('to the person reimbursed of receipt r-1');
    });

    it('owes no reimbursee copy when the uploader is the person reimbursed', async () => {
        const mine = notice({ reimburseePersonId: UPLOADER });
        await post(mine, 'uploader');
        await post(mine, 'reimbursee');
        expect(sentTo()).toEqual(['pat@example.org']);
    });

    it('owes no reimbursee copy when nobody is reimbursed', async () => {
        await post(notice({ reimburseePersonId: null }), 'reimbursee');
        expect(mockFindFirst).not.toHaveBeenCalled();
        expect(mockSendEmail).not.toHaveBeenCalled();
    });

    it('looks up only a live, sign-in-verified person', async () => {
        await post(notice(), 'reimbursee');
        expect(mockFindFirst).toHaveBeenCalledWith(expect.objectContaining({
            where: { id: REIMBURSEE, accounts: { some: {} } },
        }));
    });

    it('writes nothing for a person with no verified address', async () => {
        mockFindFirst.mockResolvedValueOnce(null);
        await post(notice(), 'reimbursee');
        mockFindFirst.mockResolvedValueOnce({ ...PEOPLE[UPLOADER], email: null });
        await post(notice(), 'uploader');
        expect(mockSendEmail).not.toHaveBeenCalled();
    });

    it('writes nothing for a person who turned off these emails', async () => {
        mockFindFirst.mockResolvedValueOnce({ ...PEOPLE[UPLOADER], notificationSettings: { emailPurchaseOutcomes: false } });
        await post(notice(), 'uploader');
        expect(mockSendEmail).not.toHaveBeenCalled();
    });

    it('hands over despite a stored all-email switch, which no longer exists', async () => {
        mockFindFirst.mockResolvedValueOnce({ ...PEOPLE[UPLOADER], notificationSettings: { email: false } });
        await post(notice(), 'uploader');
        expect(mockSendEmail).toHaveBeenCalledTimes(1);
    });

    it('rejects when the outbox write fails, so the library hands it over again', async () => {
        mockSendEmail.mockRejectedValueOnce(new Error('db down'));
        await expect(post(notice(), 'uploader')).rejects.toThrow('db down');
    });

    it('rejects, writing nothing, when the lookup fails', async () => {
        mockFindFirst.mockRejectedValueOnce(new Error('db down'));
        await expect(post(notice(), 'uploader')).rejects.toThrow('db down');
        expect(mockSendEmail).not.toHaveBeenCalled();
    });
});

describe('content', () => {
    const outcomes: [PurchaseOutcome, string][] = [
        ['receipt_rejected', 'Receipt not accepted'],
        ['expense_line_rejected', 'Receipt reviewed: a line was not approved'],
        ['reimbursement_complete', 'Reimbursement approved'],
    ];

    it.each(outcomes)('%s names only the recipient, the purchase and the link', async (outcome, subject) => {
        await post(notice({ outcome }), 'reimbursee');
        expect(mockSendEmail.mock.calls[0][1]).toBe(subject);
        expect(html()).toContain('Robin Reimbursed');
        expect(html()).toContain('a receipt for your reimbursement');
        expect(html()).toContain('Hardware Depot');
        expect(html()).toContain('October 27, 2026');
        expect(html()).toContain('href="https://app.example.org/receipts/r-1"');
        expect(html()).not.toContain('Pat Uploader');
    });

    it.each(outcomes)('%s to the uploader does not name the person reimbursed', async (outcome) => {
        await post(notice({ outcome }), 'uploader');
        expect(html()).toContain('your receipt');
        expect(html()).not.toContain('Robin Reimbursed');
    });

    it('shows a dash for a missing retailer or date and an unparsed date as stored', async () => {
        await post(notice({ retailer: null, receiptDate: null }), 'uploader');
        await post(notice({ receiptDate: '10/27/2026' }), 'uploader');
        expect(mockSendEmail.mock.calls[0][2]).toContain('Retailer: —');
        expect(mockSendEmail.mock.calls[0][2]).toContain('Date: —');
        expect(mockSendEmail.mock.calls[1][2]).toContain('Date: 10/27/2026');
    });

    it.each([
        ['confirmation_requested', 'Please confirm a receipt for your reimbursement', 'Please confirm a receipt for your reimbursement. It is waiting for you'],
        ['confirmation_reminder', 'Reminder: please confirm a receipt for your reimbursement', 'It has been waiting for you for at least a week'],
    ] as const)('%s asks the person reimbursed alone, naming the purchase and linking to the confirm page', async (outcome, subject, line) => {
        await post(notice({ outcome }), 'uploader');
        expect(mockSendEmail).not.toHaveBeenCalled();
        await post(notice({ outcome }), 'reimbursee');
        expect(sentTo()).toEqual(['robin@example.org']);
        expect(mockSendEmail.mock.calls[0][1]).toBe(subject);
        expect(html()).toContain(line);
        expect(html()).toContain('Hardware Depot');
        expect(html()).toContain('October 27, 2026');
        expect(html()).toContain('href="https://app.example.org/receipts/confirm"');
        expect(html()).not.toContain('Pat Uploader');
    });

    it('a confirmation email about their own upload links to the receipt, where they confirm it', async () => {
        await post(notice({ outcome: 'confirmation_reminder', reimburseePersonId: UPLOADER, confirmsOnReceipt: true }), 'reimbursee');
        expect(sentTo()).toEqual(['pat@example.org']);
        expect(html()).toContain('href="https://app.example.org/receipts/r-1"');
    });

    it.each(['receipt.confirmationRequested', 'receipt.confirmationReminder'] as const)('%s takes no total, reason or other person\'s name', (key) => {
        expect(Object.keys(REGISTRY[key].allowedTokens).sort()).toEqual(['actionLink', 'date', 'name', 'receipt', 'retailer']);
    });

    it.each(['receipt.rejected', 'expense.lineRejected', 'expense.reimbursementComplete'] as const)(
        '%s takes no total, reason or other person\'s name',
        (key) => {
            expect(Object.keys(REGISTRY[key].allowedTokens).sort()).toEqual(['actionLink', 'date', 'name', 'receipt', 'retailer']);
        },
    );
});
