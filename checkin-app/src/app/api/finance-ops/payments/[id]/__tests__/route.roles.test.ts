/**
 * @jest-environment node
 *
 * PATCH /api/finance-ops/payments/[id] through the real withAuth: only the board
 * claims or resolves a payment problem. Finance, which reads the queue, is
 * refused before anything is read or written.
 */
import type { NextRequest } from 'next/server';
import { PATCH } from '../route';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));

const findUnique = jest.fn();
const updateMany = jest.fn();
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: { paymentException: { findUnique: (...a: unknown[]) => findUnique(...a), updateMany: (...a: unknown[]) => updateMany(...a) } },
}));

const { getServerSession: mockSession } = jest.requireMock<{ getServerSession: jest.Mock }>('next-auth/next');

function call(action: 'claim' | 'unclaim' | 'resolve') {
    const req = new Request('http://localhost/api/finance-ops/payments/5', {
        method: 'PATCH',
        body: JSON.stringify({ action, note: 'booked' }),
    }) as unknown as NextRequest;
    return PATCH(req, { params: Promise.resolve({ id: '5' }) });
}

beforeEach(() => jest.clearAllMocks());

describe('PATCH /api/finance-ops/payments/[id] — who may act', () => {
    it.each(['claim', 'unclaim', 'resolve'] as const)('refuses finance on %s, touching nothing', async (action) => {
        mockSession.mockResolvedValue({ user: { id: 8, isFinance: true, isBoardMember: false } });
        expect((await call(action)).status).toBe(403);
        expect(findUnique).not.toHaveBeenCalled();
        expect(updateMany).not.toHaveBeenCalled();
    });

    it('refuses a member who is neither finance nor board', async () => {
        mockSession.mockResolvedValue({ user: { id: 9, isFinance: false, isBoardMember: false } });
        expect((await call('resolve')).status).toBe(403);
        expect(updateMany).not.toHaveBeenCalled();
    });
});
