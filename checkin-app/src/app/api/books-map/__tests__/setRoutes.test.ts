/**
 * @jest-environment node
 */
/**
 * PUT /api/books-map/accounts/[role] and PUT /api/books-map/classes/[budgetOwnerId]: only finance changes where money
 * is booked, the change is saved under the person who made it, and a request that names nothing usable saves nothing.
 */
import type { NextRequest as NextRequestType } from 'next/server';
import { getServerSession } from 'next-auth/next';
import type { AuthenticatedUser } from '@/types/auth';
import { setBooksMapAccount, setBooksMapClass } from '@/lib/finance/booksMap';
import { PUT as putAccount } from '../accounts/[role]/route';
import { PUT as putClass } from '../classes/[budgetOwnerId]/route';

jest.mock('@/lib/finance/booksMap', () => ({ setBooksMapAccount: jest.fn(), setBooksMapClass: jest.fn() }));

const { NextRequest } = jest.requireActual<{ NextRequest: typeof NextRequestType }>('next/server');

const member: Partial<AuthenticatedUser> = {
    id: 5, email: 'member@example.com', isSysadmin: false, isBoardMember: false, isFinance: false, programsLed: [], householdId: 7,
};
const FINANCE = { ...member, isFinance: true };
const OTHERS: [string, Partial<AuthenticatedUser>][] = [
    ['a member', member],
    ['a Board member', { ...member, isBoardMember: true }],
    ['a sysadmin', { ...member, isSysadmin: true }],
];

const ACCOUNT = { role: 'SHOPIFY_FEES', quickBooksAccountId: '35' } as const;
const CLASS = { budgetOwnerId: 2, budgetOwnerName: 'Robotics', quickBooksClassId: '700' };
const ACCOUNT_BODY = JSON.stringify({ quickBooksAccountId: '35' });
const CLASS_BODY = JSON.stringify({ quickBooksClassId: '700' });

const setAccount = jest.mocked(setBooksMapAccount);
const setClass = jest.mocked(setBooksMapClass);

const put = (path: string, body: string) => new NextRequest(`http://localhost/api/books-map/${path}`, { method: 'PUT', body });
function as(user: Partial<AuthenticatedUser>) {
    jest.mocked(getServerSession).mockResolvedValueOnce({ user, expires: '2099-01-01T00:00:00.000Z' });
}
const saveAccount = (user: Partial<AuthenticatedUser>, body: string) => {
    as(user);
    return putAccount(put('accounts/SHOPIFY_FEES', body), { params: Promise.resolve({ role: 'SHOPIFY_FEES' }) });
};
const saveClass = (user: Partial<AuthenticatedUser>, body: string, budgetOwnerId = '2') => {
    as(user);
    return putClass(put(`classes/${budgetOwnerId}`, body), { params: Promise.resolve({ budgetOwnerId }) });
};

beforeEach(() => {
    setAccount.mockReset().mockResolvedValue(ACCOUNT);
    setClass.mockReset().mockResolvedValue(CLASS);
    jest.spyOn(console, 'info').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
});

describe('PUT /api/books-map/accounts/[role]', () => {
    test("finance sets the named role's account, recorded as theirs", async () => {
        const res = await saveAccount(FINANCE, ACCOUNT_BODY);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual(ACCOUNT);
        expect(setAccount).toHaveBeenCalledWith(5, 'SHOPIFY_FEES', { quickBooksAccountId: '35' });
    });

    test.each(OTHERS)('%s is refused and nothing is saved', async (_who, user) => {
        expect((await saveAccount(user, ACCOUNT_BODY)).status).toBe(403);
        expect(setAccount).not.toHaveBeenCalled();
    });

    test('a body that is not JSON is refused and nothing is saved', async () => {
        const res = await saveAccount(FINANCE, '{');
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe('Invalid JSON');
        expect(setAccount).not.toHaveBeenCalled();
    });
});

describe('PUT /api/books-map/classes/[budgetOwnerId]', () => {
    test("finance sets the named bucket's Class, recorded as theirs", async () => {
        const res = await saveClass(FINANCE, CLASS_BODY);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual(CLASS);
        expect(setClass).toHaveBeenCalledWith(5, 2, { quickBooksClassId: '700' });
    });

    test.each(OTHERS)('%s is refused and nothing is saved', async (_who, user) => {
        expect((await saveClass(user, CLASS_BODY)).status).toBe(403);
        expect(setClass).not.toHaveBeenCalled();
    });

    test.each([
        ['a bucket id that is not a number', CLASS_BODY, 'robotics', 'Invalid bucket id'],
        ['a body that is not JSON', '{', '2', 'Invalid JSON'],
    ])('%s is refused and nothing is saved', async (_what, body, budgetOwnerId, error) => {
        const res = await saveClass(FINANCE, body, budgetOwnerId);
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe(error);
        expect(setClass).not.toHaveBeenCalled();
    });
});
