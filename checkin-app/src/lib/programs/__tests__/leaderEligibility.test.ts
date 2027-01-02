/**
 * @jest-environment node
 */
import { LEADER_EMAIL_REQUIRED, LEADER_NEEDS_EMAIL, leaderEmailClearRefusal, leaderEmailRefusal, leaderIneligibilities, leaderIneligibilityReason, leadsUnfinishedProgram } from '@/lib/programs/leaderEligibility';
import { checkValidFor, loadCheckReviews } from '@/lib/membership/checkStanding';
import type { DbClient } from '@/lib/db-client';

jest.mock('@/lib/membership/checkStanding', () => ({
    ...jest.requireActual('@/lib/membership/checkStanding'),
    checkValidFor: jest.fn(),
    loadCheckReviews: jest.fn(),
}));

const db = {} as DbClient;

const window = new Date('2099-01-01');

describe('leaderIneligibilityReason', () => {
    it('admits a cleared ACTIVE member', () => {
        expect(leaderIneligibilityReason(true, 'CLEARED', window)).toBeNull();
    });

    it('names the membership first, then the clearance', () => {
        expect(leaderIneligibilityReason(false, 'CLEARED', window)).toMatch(/active Treehouse Membership/);
        for (const standing of ['NONE', 'PENDING', 'DISPUTED'] as const) {
            expect(leaderIneligibilityReason(true, standing, window)).toMatch(/background-check clearance/);
        }
    });

    it('tells the Board to set the interval while none is set', () => {
        expect(leaderIneligibilityReason(true, 'NONE', null)).toMatch(/Board must set the background-check interval/);
    });
});

describe('leaderIneligibilities', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        (checkValidFor as jest.Mock).mockResolvedValue(new Date('2099-01-01'));
        (loadCheckReviews as jest.Mock).mockImplementation(async (_db: unknown, ids: number[]) => new Map(ids.map((id) => [id, []])));
    });

    it('gives each person the reason the single check would give', async () => {
        const reasons = await leaderIneligibilities(db, [
            { id: 1, isMember: true, lastBackgroundCheck: new Date('2099-06-01') },
            { id: 2, isMember: false, lastBackgroundCheck: new Date('2099-06-01') },
            { id: 3, isMember: true, lastBackgroundCheck: new Date('2098-01-01') },
        ], 2099, 'leader');
        expect(checkValidFor).toHaveBeenCalledWith(2099, db);
        expect(reasons.get(1)).toBeNull();
        expect(reasons.get(2)).toMatch(/active Treehouse Membership/);
        expect(reasons.get(3)).toMatch(/background-check clearance/);
    });

    it('judges an administrator on the check date alone, and a leader on the review too', async () => {
        (loadCheckReviews as jest.Mock).mockResolvedValue(new Map([[1, [{ id: 7, status: 'BLOCKED', bgConsentAt: true, sentBack: false }]]]));
        const people = [{ id: 1, isMember: true, lastBackgroundCheck: new Date('2099-06-01') }];
        expect((await leaderIneligibilities(db, people, 2099, 'administrator')).get(1)).toBeNull();
        expect((await leaderIneligibilities(db, people, 2099, 'leader')).get(1)).toMatch(/background-check clearance/);
        expect((await leaderIneligibilities(db, [{ ...people[0], lastBackgroundCheck: null }], 2099, 'administrator')).get(1)).toMatch(/background-check clearance/);
    });

    it.each([
        ['leader', 'Program Leader must be in an active Treehouse Membership', 'The Board must set the background-check interval before a Program Leader can be named'],
        ['administrator', 'A program administrator must be in an active Treehouse Membership', 'The Board must set the background-check interval before a program administrator can be named'],
    ] as const)('names the position being filled: %s', async (position, notMember, noInterval) => {
        const people = [{ id: 1, isMember: false, lastBackgroundCheck: null }];
        expect((await leaderIneligibilities(db, people, 2099, position)).get(1)).toBe(notMember);
        (checkValidFor as jest.Mock).mockResolvedValue(null);
        expect((await leaderIneligibilities(db, people, 2099, position)).get(1)).toBe(noInterval);
    });

    it('reads nothing for nobody', async () => {
        expect((await leaderIneligibilities(db, [], 2099, 'leader')).size).toBe(0);
        expect(checkValidFor).not.toHaveBeenCalled();
    });
});

describe('leaderEmailRefusal', () => {
    it('refuses a person with no email, or a blank one', () => {
        expect(leaderEmailRefusal({ email: null })).toBe(LEADER_NEEDS_EMAIL);
        expect(leaderEmailRefusal({ email: '  ' })).toBe(LEADER_NEEDS_EMAIL);
    });

    it('admits a person with an email', () => {
        expect(leaderEmailRefusal({ email: 'lead@example.com' })).toBeNull();
    });
});

describe('leaderEmailClearRefusal', () => {
    const count = jest.fn();
    const programs = { program: { count } } as unknown as DbClient;

    beforeEach(() => count.mockReset());

    it('refuses blanking the email of a leader of an unfinished program', async () => {
        count.mockResolvedValue(1);
        for (const email of [null, '', '   ']) {
            expect(await leaderEmailClearRefusal(programs, 7, email, 'lead@example.com')).toBe(LEADER_EMAIL_REQUIRED);
        }
        expect(count).toHaveBeenCalledWith({ where: { leadMentorId: { in: [7] }, phase: { not: 'FINISHED' } } });
    });

    it('allows blanking it once no unfinished program has them as leader', async () => {
        count.mockResolvedValue(0);
        expect(await leaderEmailClearRefusal(programs, 7, '', 'lead@example.com')).toBeNull();
    });

    it('lets a leader with no email on file save their record unchanged', async () => {
        count.mockResolvedValue(1);
        expect(await leaderEmailClearRefusal(programs, 7, '', null)).toBeNull();
        expect(count).not.toHaveBeenCalled();
    });

    it('never looks when the save keeps or changes the address', async () => {
        expect(await leaderEmailClearRefusal(programs, 7, undefined, 'lead@example.com')).toBeNull();
        expect(await leaderEmailClearRefusal(programs, 7, 'new@example.com', 'lead@example.com')).toBeNull();
        expect(count).not.toHaveBeenCalled();
    });

    it('counts nobody as leading for an empty list', async () => {
        expect(await leadsUnfinishedProgram(programs, [])).toBe(false);
        expect(count).not.toHaveBeenCalled();
    });
});
