/**
 * @jest-environment node
 */
/**
 * GET /api/people/search through handler(). Operations reads the directory's
 * role pills and the badge year (an owner decision), and never a date of
 * birth, age declaration or background-check date. Board and sysadmin read
 * the full row; anyone else is refused before the database is read.
 */
import type { NextRequest } from 'next/server';
import { getServerSession } from 'next-auth/next';
import { GET } from '../route';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));

const findManyMock = jest.fn();
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        person: { findMany: (...args: unknown[]) => findManyMock(...args) },
        boardSettings: { findUnique: jest.fn().mockResolvedValue({ orgMembershipYearBoundary: new Date('2020-09-01') }) },
    },
}));

const mockSession = getServerSession as jest.Mock;

const ROLES = { isSysadmin: false, isBoardMember: false, isKeyholder: false, isOperations: false, isFinance: false };
function signIn(claims: Record<string, boolean>) {
    mockSession.mockResolvedValue({ user: { id: 9, ...ROLES, ...claims } });
}

const get = async (query: string) => GET(new Request(`http://localhost/api/people/search?${query}`) as unknown as NextRequest);

const directoryRow = {
    id: 20,
    name: 'Lee Rivera',
    nickname: 'Lee',
    email: 'lee@x.test',
    phone: '555-0199',
    dateOfBirth: new Date('1980-01-01'),
    ageToCome: 'ADULT',
    isDeclaredAdult: false,
    lastBackgroundCheck: new Date('2025-06-01'),
    roles: [{ role: 'BOARD' }, { role: 'KEYHOLDER' }],
    household: { id: 7, name: 'Rivera', householdMembers: [{ id: 20, name: 'Lee Rivera', email: 'lee@x.test', isHouseholdLead: true }], orgMembership: { status: 'ACTIVE' } },
};

beforeEach(() => jest.clearAllMocks());

describe('GET /api/people/search — Operations view', () => {
    it('keeps the role pills and household standing, and drops age and check dates', async () => {
        signIn({ isOperations: true });
        findManyMock.mockResolvedValue([directoryRow]);
        const res = await get('q=lee');
        expect(res.status).toBe(200);
        const [seen] = (await res.json()).people;
        expect(seen).toMatchObject({
            id: 20, name: 'Lee Rivera', email: 'lee@x.test', phone: '555-0199', isMember: true,
            isBoardMember: true, isKeyholder: true, isSysadmin: false, isOperations: false,
            household: { id: 7, name: 'Rivera', orgMembership: { status: 'ACTIVE' } },
        });
        for (const field of ['dateOfBirth', 'ageToCome', 'isDeclaredAdult', 'lastBackgroundCheck']) {
            expect(seen).not.toHaveProperty(field);
        }
    });

    it('keeps the badge year on the active roster', async () => {
        signIn({ isOperations: true });
        findManyMock.mockResolvedValue([{ id: 20, name: 'Lee Rivera', nickname: 'Lee', household: { orgMembership: { processes: [{ id: 1 }] } } }]);
        const res = await get('roster=active&year=2026-2027');
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ people: [{ id: 20, name: 'Lee Rivera', nickname: 'Lee', year: '2026-2027' }] });
    });

    it.each(['isBoardMember', 'isSysadmin'])('gives the full row (%s)', async (role) => {
        signIn({ [role]: true });
        findManyMock.mockResolvedValue([directoryRow]);
        const [seen] = (await (await get('q=lee')).json()).people;
        expect(seen).toMatchObject({ ageToCome: 'ADULT', isDeclaredAdult: false, lastBackgroundCheck: '2025-06-01T00:00:00.000Z', dateOfBirth: '1980-01-01T00:00:00.000Z' });
    });
});

describe('GET /api/people/search gate', () => {
    it('refuses an anonymous caller with 401', async () => {
        mockSession.mockResolvedValue(null);
        expect((await get('q=lee')).status).toBe(401);
        expect(findManyMock).not.toHaveBeenCalled();
    });

    it('refuses a caller who is not sysadmin, board or operations with 403', async () => {
        signIn({ isKeyholder: true, isFinance: true });
        expect((await get('q=lee')).status).toBe(403);
        expect(findManyMock).not.toHaveBeenCalled();
    });
});
