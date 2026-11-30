/**
 * @jest-environment node
 *
 * GET /api/membership/payment serves only a lead of the caller's own household, and
 * returns the finance contact address setting beside the fee, or null when it is unset.
 * The real handler() runs, so the registry's household-lead-only gate decides who is admitted.
 */
jest.mock('@/lib/auth', () => ({ authenticateRequest: jest.fn() }));
jest.mock('@/lib/membership/payment', () => ({
    ensurePaymentLinkForUser: jest.fn().mockResolvedValue({ amountCents: 12500, checkoutUrl: 'https://shop.example/checkout' }),
    PaymentError: jest.requireActual<typeof import('@/lib/membership/payment')>('@/lib/membership/payment').PaymentError,
}));

import type { NextRequest as NextRequestType } from 'next/server';
import { GET } from '../route';
import prisma from '@/lib/prisma';
import { authenticateRequest } from '@/lib/auth';
import { ensurePaymentLinkForUser, PaymentError } from '@/lib/membership/payment';
import type { AuthResult, AuthenticatedUser } from '@/types/auth';

const { NextRequest } = jest.requireActual<{ NextRequest: typeof NextRequestType }>('next/server');

const noFlags: AuthenticatedUser = {
    id: 7,
    email: 'caller@x.test',
    isSysadmin: false,
    isBoardMember: false,
    isKeyholder: false,
    isBackgroundCheckReviewer: false,
    isOperations: false,
    isInventoryManager: false,
    isFinance: false,
};

type DbPerson = { householdId: number | null; isHouseholdLead: boolean } | null;
let dbPerson: DbPerson;

const get = (auth: AuthResult = { type: 'session', user: noFlags }) => {
    jest.mocked(authenticateRequest).mockResolvedValue(auth);
    return GET(new NextRequest('http://localhost/api/membership/payment'));
};

beforeEach(() => {
    dbPerson = { householdId: 3, isHouseholdLead: true };
    Object.assign(prisma.person, { findUnique: jest.fn(async () => dbPerson) });
    jest.mocked(ensurePaymentLinkForUser).mockClear();
});

describe('GET /api/membership/payment lead gate', () => {
    it.each([
        ['a sysadmin who is not a lead', { householdId: 3, isHouseholdLead: false }, { isSysadmin: true }],
        ['a Board member who is not a lead', { householdId: 3, isHouseholdLead: false }, { isBoardMember: true }],
        ['a non-lead household member', { householdId: 3, isHouseholdLead: false }, {}],
        ['a user with no household', null, { isSysadmin: true, isBoardMember: true }],
    ])('refuses %s with 403', async (_label, person, flags) => {
        dbPerson = person;
        prisma.boardSettings.findUnique = jest.fn();
        const res = await get({ type: 'session', user: { ...noFlags, ...flags } });
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: 'Forbidden' });
        expect(ensurePaymentLinkForUser).not.toHaveBeenCalled();
        expect(prisma.boardSettings.findUnique).not.toHaveBeenCalled();
    });

    it('serves a lead of their own household', async () => {
        prisma.boardSettings.findUnique = jest.fn().mockResolvedValue(null);
        const res = await get();
        expect(res.status).toBe(200);
        expect(ensurePaymentLinkForUser).toHaveBeenCalledWith(7);
    });

    it('refuses an unauthenticated caller with 401', async () => {
        prisma.boardSettings.findUnique = jest.fn();
        const res = await get({ type: 'unauthenticated' });
        expect(res.status).toBe(401);
        expect(prisma.boardSettings.findUnique).not.toHaveBeenCalled();
    });
});

describe('GET /api/membership/payment errors', () => {
    it('returns a PaymentError as its status, message and code', async () => {
        prisma.boardSettings.findUnique = jest.fn().mockResolvedValue(null);
        jest.mocked(ensurePaymentLinkForUser).mockRejectedValueOnce(new PaymentError('wrong_phase', 'No application is awaiting payment.'));
        const res = await get();
        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({ error: 'No application is awaiting payment.', code: 'wrong_phase' });
    });
});

describe('GET /api/membership/payment finance contact', () => {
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
