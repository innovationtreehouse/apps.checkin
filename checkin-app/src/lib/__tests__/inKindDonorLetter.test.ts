/**
 * @jest-environment node
 */
jest.mock('@/lib/emailOutbox', () => ({ postKeyed: jest.fn().mockResolvedValue(undefined), outboxStatesByKey: jest.fn() }));
jest.mock('@/lib/emailRecipients', () => ({ listTarget: jest.fn() }));
jest.mock('@/lib/components/host', () => ({ getOrg: jest.fn().mockResolvedValue({ id: 'org-1', name: 'Example Makerspace' }) }));

import prisma from '@/lib/prisma';
import { postKeyed } from '@/lib/emailOutbox';
import { listTarget } from '@/lib/emailRecipients';
import { donorLetterMail, goodsSentence } from '../inKindDonorLetter';
import type { DonorLetter } from '@checkin/bulk-donation';

const LETTER: DonorLetter = {
    source: 'manual',
    giftId: 12,
    to: 'pat@example.org',
    donorFirstName: 'Pat',
    donorLastName: 'Doe',
    donorCompanyName: 'Acme',
    goods: [{ quantity: 2, description: 'drill press' }, { quantity: 1, description: 'shop vacuum' }],
    dateGiven: '2026-03-07',
};

const settings = (taxIdNumber: string | null, donorLetterOrgName: string | null = null) => {
    prisma.boardSettings.findUnique = jest.fn().mockResolvedValue({ taxIdNumber, donorLetterOrgName });
};

beforeEach(() => {
    jest.mocked(postKeyed).mockClear();
    jest.mocked(listTarget).mockResolvedValue({ to: 'finance@example.org' });
});

describe('the donor letter host', () => {
    it('holds every letter while the EIN is unset, writing nothing', async () => {
        settings(null);
        expect(await donorLetterMail.held()).toBe(true);
        expect(await donorLetterMail.post(LETTER, 'in-kind-letter-manual-12')).toBe('held');
        expect(postKeyed).not.toHaveBeenCalled();
    });

    it('fills the template with the goods, the date, the org and its EIN, replying to the finance list', async () => {
        settings('12-3456789');
        expect(await donorLetterMail.held()).toBe(false);
        expect(await donorLetterMail.post(LETTER, 'in-kind-letter-manual-12')).toBe('handed_over');
        expect(postKeyed).toHaveBeenCalledWith({
            key: 'donation.inKindThanks',
            to: 'pat@example.org',
            ctx: { goods: '2 × drill press, 1 × shop vacuum', dateGiven: 'March 7, 2026', orgName: 'Example Makerspace', taxIdNumber: '12-3456789', donorName: 'Pat Doe (Acme)' },
            about: 'for in-kind gift manual 12',
            idempotencyKey: 'in-kind-letter-manual-12',
            headers: { 'Reply-To': 'finance@example.org' },
        });
    });

    it.each([
        ['the name set on Settings → Email', 'Example Makerspace Inc.', 'Example Makerspace Inc.'],
        ['the org registry name while unset', null, 'Example Makerspace'],
        ['the org registry name while blank', '  ', 'Example Makerspace'],
    ])('states %s', async (_what, saved, stated) => {
        settings('12-3456789', saved);
        expect(await donorLetterMail.held()).toBe(false);
        expect(await donorLetterMail.post(LETTER, 'in-kind-letter-manual-12')).toBe('handed_over');
        expect(jest.mocked(postKeyed).mock.calls[0][0].ctx).toMatchObject({ orgName: stated });
    });

    it('still holds the letter for the EIN when a name is set', async () => {
        settings(null, 'Example Makerspace Inc.');
        expect(await donorLetterMail.post(LETTER, 'in-kind-letter-manual-12')).toBe('held');
    });

    it('leaves the Reply-To header off while the finance list is unset', async () => {
        settings('12-3456789');
        jest.mocked(listTarget).mockResolvedValue({ to: null, reason: 'unset' });
        await donorLetterMail.post(LETTER, 'in-kind-letter-manual-12');
        expect(jest.mocked(postKeyed).mock.calls[0][0]).not.toHaveProperty('headers');
    });

    it('names no donor in what the Problems list shows', async () => {
        settings('12-3456789');
        await donorLetterMail.post(LETTER, 'in-kind-letter-manual-12');
        expect(jest.mocked(postKeyed).mock.calls[0][0].about).not.toMatch(/Pat|Doe|Acme|@/);
    });

    it('joins the goods into one phrase', () => {
        expect(goodsSentence([{ quantity: 3, description: 'clamps' }])).toBe('3 × clamps');
    });
});
