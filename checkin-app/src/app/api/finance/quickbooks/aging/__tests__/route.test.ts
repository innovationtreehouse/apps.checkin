/**
 * @jest-environment node
 */
/** GET /api/finance/quickbooks/aging: finance or board only, with the QuickBooksPostingAging fields the registry lets through. */
import type { NextRequest as NextRequestType } from 'next/server';
import { getServerSession } from 'next-auth/next';
import type { AuthenticatedUser } from '@/types/auth';
import { postingAging } from '@/lib/finance/postingAging';
import { GET } from '../route';

jest.mock('@/lib/finance/postingAging', () => ({ postingAging: jest.fn() }));

const { NextRequest } = jest.requireActual<{ NextRequest: typeof NextRequestType }>('next/server');

const member: Partial<AuthenticatedUser> = {
    id: 5, email: 'member@x.test', isSysadmin: false, isBoardMember: false, isFinance: false, programsLed: [], householdId: 7,
};
const READY = new Date('2026-11-20T12:00:00.000Z');
const AGING = { thresholdDays: 7, aged: [{ lane: 'income' as const, id: '31', readyAt: READY, ageDays: 22 }] };

function read(user: Partial<AuthenticatedUser>) {
    jest.mocked(getServerSession).mockResolvedValueOnce({ user, expires: '2099-01-01T00:00:00.000Z' });
    return GET(new NextRequest('http://localhost/api/finance/quickbooks/aging'));
}

beforeEach(() => {
    jest.mocked(postingAging).mockReset().mockResolvedValue(AGING);
});

test.each([['FINANCE', { ...member, isFinance: true }], ['Board', { ...member, isBoardMember: true }]])('%s reads the aging list', async (_who, user) => {
    const res = await read(user);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ thresholdDays: 7, aged: [{ lane: 'income', id: '31', readyAt: READY.toISOString(), ageDays: 22 }] });
});

test('a member is refused and nothing is read', async () => {
    expect((await read(member)).status).toBe(403);
    expect(postingAging).not.toHaveBeenCalled();
});
