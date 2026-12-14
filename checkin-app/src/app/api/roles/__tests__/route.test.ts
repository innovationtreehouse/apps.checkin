/**
 * @jest-environment node
 */
import { PATCH } from '../route';
import { getServerSession } from 'next-auth/next';
import prisma from '@/lib/prisma';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/prisma', () => ({ __esModule: true, default: { $transaction: jest.fn() } }));

const patch = (body?: string) =>
    PATCH(new Request('http://localhost:4000/api/roles', { method: 'PATCH', ...(body === undefined ? {} : { body }) }) as unknown as import('next/server').NextRequest);

describe('PATCH /api/roles body validation', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 7, isBoardMember: true } });
    });

    it.each([
        ['no body', undefined],
        ['an empty string', ''],
        ['malformed JSON', '{'],
        ['JSON null', 'null'],
        ['a JSON array', '[]'],
        ['an empty object', '{}'],
        ['a string targetUserId', JSON.stringify({ targetUserId: 'abc', isKeyholder: true })],
        ['a fractional targetUserId', JSON.stringify({ targetUserId: 1.5, isKeyholder: true })],
    ])('answers %s with 400 and writes nothing', async (_label, body) => {
        const res = await patch(body);
        expect(res.status).toBe(400);
        expect(typeof (await res.json()).error).toBe('string');
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });
});
