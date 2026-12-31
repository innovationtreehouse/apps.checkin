/**
 * @jest-environment node
 */
/** Both reads of the board's trusted-adult page take the same `?list=` choice. */
import type { NextRequest } from 'next/server';
import { getServerSession } from 'next-auth/next';
import { GET as LIST } from '../route';
import { GET as CONFLICTS } from '../conflicts/route';

const findMany = jest.fn();
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        trustedAdult: { findMany: (...a: unknown[]) => findMany(...a) },
        person: { findUnique: async () => ({ householdId: 10, household: { householdMembers: [] } }) },
    },
}));

const mockSession = getServerSession as jest.Mock;

beforeEach(() => {
    mockSession.mockResolvedValue({ user: { id: 1, isBoardMember: true } });
    findMany.mockReset();
    findMany.mockResolvedValue([]);
});

describe.each([
    ['the list', LIST, '/api/safety/trusted-adults'],
    ['the conflict check', CONFLICTS, '/api/safety/trusted-adults/conflicts'],
])('%s', (_name, GET, path) => {
    const get = (query: string) => GET(new Request(`http://localhost${path}${query}`) as unknown as NextRequest);
    const lastWhere = () => findMany.mock.lastCall?.[0].where;

    it('reads the queue with no list named', async () => {
        expect((await get('')).status).toBe(200);
        expect(findMany).toHaveBeenCalledTimes(2);
        expect(lastWhere()).toEqual({
            household: { archivedAt: null },
            OR: [
                { reviews: { some: { status: { in: ['PENDING_BOARD_REVIEW', 'PENDING_SUBJECT_ACTION'] } } } },
                { id: { notIn: [] }, reviews: { some: { status: 'EXPIRED' }, none: { status: 'APPROVED', reviewBy: { gte: expect.any(Date) } } } },
            ],
        });
    });

    it('reads the decided links for list=decided', async () => {
        findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 7, reviews: [{ status: 'DENIED' }] }, { id: 8, reviews: [{ status: 'REVOKED' }] }]);
        expect((await get('?list=decided')).status).toBe(200);
        expect(lastWhere()).toMatchObject({ id: { in: [7] } });
    });

    it.each(['?list=all', '?list=queue', '?list='])('refuses %s', async (query) => {
        expect((await get(query)).status).toBe(400);
        expect(findMany).not.toHaveBeenCalled();
    });

    it('refuses the decided list to a caller off the board', async () => {
        mockSession.mockResolvedValue({ user: { id: 1 } });
        expect((await get('?list=decided')).status).toBe(403);
        expect(findMany).not.toHaveBeenCalled();
    });
});
