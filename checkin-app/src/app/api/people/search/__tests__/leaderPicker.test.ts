/**
 * @jest-environment node
 */
/**
 * GET /api/people/search?filter=adults backs the Program Leader pickers: each person
 * carries the reason the server's leader check would refuse them, from the same helper.
 */
import type { NextRequest } from 'next/server';
import { getServerSession } from 'next-auth/next';
import { GET } from '../route';
import { leaderIneligibilities, OWN_HOUSEHOLD_LEADER } from '@/lib/programs/leaderEligibility';
import { SIGN_IN_FIRST } from '@/lib/person/positionEligibility';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/programs/leaderEligibility', () => ({ ...jest.requireActual('@/lib/programs/leaderEligibility'), leaderIneligibilities: jest.fn() }));

const findManyMock = jest.fn();
const findUniqueMock = jest.fn();
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        person: {
            findMany: (...args: unknown[]) => findManyMock(...args),
            findUnique: (...args: unknown[]) => findUniqueMock(...args),
        },
        boardSettings: { findUnique: jest.fn().mockResolvedValue({ orgMembershipYearBoundary: new Date('2020-09-01') }) },
    },
}));

const checked = new Date('2099-06-01');
const person = (id: number, status: string, householdId = id) => ({
    id, name: `P${id}`, nickname: null, email: `p${id}@example.com`, phone: null, dateOfBirth: null, isDeclaredAdult: true,
    lastBackgroundCheck: checked, householdJoinPending: false, _count: { accounts: 0 }, roles: [], household: { id: householdId, name: 'H', householdMembers: [], orgMembership: { status } },
});

const get = async (query: string) => (await (await GET(new Request(`http://localhost/api/people/search?${query}`) as unknown as NextRequest)).json()).people;

beforeEach(() => {
    jest.clearAllMocks();
    findManyMock.mockResolvedValue([person(1, 'ACTIVE'), person(2, 'REVOKED')]);
    findUniqueMock.mockResolvedValue({ householdId: 9 });
    (leaderIneligibilities as jest.Mock).mockResolvedValue(new Map([[1, null], [2, 'Program Leader must be in an active Treehouse Membership']]));
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 9, isBoardMember: true } });
});

describe('GET /api/people/search — leader picker', () => {
    it('marks each adult with the shared helper’s reason', async () => {
        const people = await get('q=p&filter=adults');
        expect(leaderIneligibilities).toHaveBeenCalledWith(expect.anything(), [
            { id: 1, isMember: true, lastBackgroundCheck: checked },
            { id: 2, isMember: false, lastBackgroundCheck: checked },
        ], expect.any(Number), 'administrator');
        expect(people.map((p: { leaderIneligibility: string | null }) => p.leaderIneligibility)).toEqual([null, expect.stringMatching(/active Treehouse Membership/)]);
    });

    it("judges a program's picker for that program's membership year", async () => {
        await get('q=p&filter=adults&year=2031');
        expect(leaderIneligibilities).toHaveBeenCalledWith(expect.anything(), expect.anything(), 2031, 'administrator');
    });

    it('asks as a leader only for a Program Leader picker', async () => {
        await get('q=p&filter=adults&position=leader');
        expect(leaderIneligibilities).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.any(Number), 'leader');
    });

    it('adds the sign-in reason for a Program Leader picker only, after the leader reasons', async () => {
        const reasonsFor = async (query: string) => (await get(query)).map((p: { leaderIneligibility: string | null }) => p.leaderIneligibility);
        expect(await reasonsFor('q=p&filter=adults&position=leader')).toEqual([SIGN_IN_FIRST, expect.stringMatching(/active Treehouse Membership/)]);
        expect(await reasonsFor('q=p&filter=adults')).toEqual([null, expect.any(String)]);
    });

    describe('for the searcher (9) and a member of their household (3)', () => {
        const reasonsFor = async (query: string) => Object.fromEntries((await get(query)).map((p: { id: number; leaderIneligibility?: string | null }) => [p.id, p.leaderIneligibility]));

        beforeEach(() => {
            findManyMock.mockResolvedValue([person(9, 'ACTIVE'), person(3, 'REVOKED', 9), person(1, 'ACTIVE')]);
            (leaderIneligibilities as jest.Mock).mockResolvedValue(new Map([[9, null], [3, 'Program Leader must be in an active Treehouse Membership'], [1, null]]));
        });

        it('gives a Program Leader picker the own-household reason, ahead of any other', async () => {
            expect(await reasonsFor('q=p&filter=adults&position=leader')).toEqual({ 9: OWN_HOUSEHOLD_LEADER, 3: OWN_HOUSEHOLD_LEADER, 1: SIGN_IN_FIRST });
        });

        it('gives the administrator picker no own-household reason', async () => {
            expect(await reasonsFor('q=p&filter=adults')).toEqual({ 9: null, 3: expect.stringMatching(/active Treehouse Membership/), 1: null });
        });
    });

    it('leaves the plain directory search unmarked', async () => {
        const people = await get('q=p');
        expect(leaderIneligibilities).not.toHaveBeenCalled();
        expect(people[0]).not.toHaveProperty('leaderIneligibility');
    });

    it('never gives Operations a reason, which would reveal check standing', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 9, isOperations: true } });
        const people = await get('q=p&filter=adults');
        expect(leaderIneligibilities).not.toHaveBeenCalled();
        expect(people[0]).not.toHaveProperty('leaderIneligibility');
    });
});
