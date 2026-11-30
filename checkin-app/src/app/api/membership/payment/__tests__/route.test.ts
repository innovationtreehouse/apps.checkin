/**
 * @jest-environment node
 *
 * GET /api/membership/payment serves only a lead of the caller's own household, and
 * returns the finance contact address setting beside the fee, or null when it is unset.
 * withAuth is a passthrough so the handler sees the injected session.
 */
jest.mock('@/lib/auth', () => ({
    withAuth: (_opts: unknown, handler: (req: Request, auth: unknown) => unknown) =>
        (req: Request, auth: unknown) => handler(req, auth),
}));
jest.mock('@/lib/household/leads', () => ({ householdLeadship: jest.fn() }));
jest.mock('@/lib/membership/payment', () => ({
    ensurePaymentLinkForUser: jest.fn().mockResolvedValue({ amountCents: 12500, checkoutUrl: 'https://shop.example/checkout' }),
    PaymentError: class PaymentError extends Error {},
}));

import { GET } from '../route';
import prisma from '@/lib/prisma';
import { householdLeadship } from '@/lib/household/leads';
import { ensurePaymentLinkForUser } from '@/lib/membership/payment';

type Get = (req: Request, auth: unknown) => Promise<Response>;
const SESSION = { type: 'session', user: { id: 7, isBoardMember: false } };
const get = (auth: unknown = SESSION) => (GET as unknown as Get)(new Request('http://localhost/api/membership/payment'), auth);

const LEAD = { householdId: 3, isLead: true, canManage: true };
beforeEach(() => {
    jest.mocked(householdLeadship).mockReset().mockResolvedValue(LEAD);
    jest.mocked(ensurePaymentLinkForUser).mockClear();
});

describe('GET /api/membership/payment lead gate', () => {
    it.each([
        ['a sysadmin who is not a lead', { householdId: 3, isLead: false, canManage: true }, { isSysadmin: true, isBoardMember: false }],
        ['a Board member who is not a lead', { householdId: 3, isLead: false, canManage: false }, { isSysadmin: false, isBoardMember: true }],
        ['a member who is not a lead', { householdId: 3, isLead: false, canManage: false }, { isSysadmin: false, isBoardMember: false }],
        ['a user with no household', null, { isSysadmin: true, isBoardMember: true }],
    ])('refuses %s with 403', async (_label, leadship, flags) => {
        jest.mocked(householdLeadship).mockResolvedValue(leadship);
        prisma.boardSettings.findUnique = jest.fn();
        const res = await get({ type: 'session', user: { id: 7, ...flags } });
        expect(res.status).toBe(403);
        expect((await res.json()).error).toBe('Forbidden: Only a household lead can view the membership fee');
        expect(ensurePaymentLinkForUser).not.toHaveBeenCalled();
        expect(prisma.boardSettings.findUnique).not.toHaveBeenCalled();
    });

    it('serves a lead of their own household', async () => {
        prisma.boardSettings.findUnique = jest.fn().mockResolvedValue(null);
        const res = await get();
        expect(res.status).toBe(200);
        expect(householdLeadship).toHaveBeenCalledWith(7);
        expect(ensurePaymentLinkForUser).toHaveBeenCalledWith(7);
    });
});

describe('GET /api/membership/payment finance contact', () => {
    it('refuses a caller without a session', async () => {
        prisma.boardSettings.findUnique = jest.fn();
        const res = await get({ type: 'kiosk' });
        expect(res.status).toBe(401);
        expect(prisma.boardSettings.findUnique).not.toHaveBeenCalled();
    });

    it.each([
        [{ financeContactEmail: ' finance@example.org ' }, 'finance@example.org'],
        [{ financeContactEmail: null }, null],
        [{ financeContactEmail: '' }, null],
        [{ financeContactEmail: '  ' }, null],
        [null, null],
    ])('returns %o as %p', async (row, expected) => {
        prisma.boardSettings.findUnique = jest.fn().mockResolvedValue(row);
        const res = await get();
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ amountCents: 12500, checkoutUrl: 'https://shop.example/checkout', financeContactEmail: expected });
    });
});
