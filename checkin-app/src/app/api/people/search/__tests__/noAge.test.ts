/**
 * @jest-environment node
 */
/**
 * GET /api/people/search?filter=noAge lists the people System Status counts as having
 * no age on file, for the roles that may read an age.
 */
import type { NextRequest } from 'next/server';
import { getServerSession } from 'next-auth/next';
import { NO_AGE_ON_FILE } from '@/lib/programAge';
import { GET } from '../route';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));

const findManyMock = jest.fn();
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        person: { findMany: (...args: unknown[]) => findManyMock(...args) },
        boardSettings: { findUnique: jest.fn().mockResolvedValue(null) },
    },
}));

const signIn = (claims: Record<string, boolean>) => (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 9, ...claims } });
const get = (query: string) => GET(new Request(`http://localhost/api/people/search?${query}`) as unknown as NextRequest);

beforeEach(() => {
    jest.clearAllMocks();
    findManyMock.mockResolvedValue([]);
});

describe('GET /api/people/search?filter=noAge', () => {
    it.each(['isBoardMember', 'isSysadmin'])('lists everyone in a live household with no age on file, with no search term (%s)', async (role) => {
        signIn({ [role]: true });
        expect((await get('filter=noAge')).status).toBe(200);
        const { where, take } = findManyMock.mock.calls[0][0];
        expect(where).toEqual({ household: { archivedAt: null }, AND: [NO_AGE_ON_FILE] });
        expect(take).toBeUndefined();
    });

    it('narrows a search term rather than replacing it', async () => {
        signIn({ isBoardMember: true });
        await get('q=lee&filter=noAge');
        expect(findManyMock.mock.calls[0][0].where.AND).toEqual([
            { OR: [{ name: { contains: 'lee', mode: 'insensitive' } }, { email: { contains: 'lee', mode: 'insensitive' } }] },
            NO_AGE_ON_FILE,
        ]);
    });

    it('is off by default', async () => {
        signIn({ isBoardMember: true });
        await get('q=');
        expect(findManyMock.mock.calls[0][0].where.AND).toEqual([]);
    });

    it('refuses Operations, who never sees an age, before reading anyone', async () => {
        signIn({ isOperations: true });
        expect((await get('filter=noAge')).status).toBe(403);
        expect(findManyMock).not.toHaveBeenCalled();
    });

    it('serves someone who holds Operations and the Board role', async () => {
        signIn({ isOperations: true, isBoardMember: true });
        expect((await get('filter=noAge')).status).toBe(200);
    });
});
