import type { DbClient } from '@/lib/db-client';
import { checkValidFromForYear, positionCheckStanding, positionHolders } from '../positionHolders';

describe('position check standing', () => {
    const boundary = new Date('2000-09-01');
    const validFrom = checkValidFromForYear(boundary, 27, 2026);
    const adult = { dateOfBirth: new Date('1990-01-01'), isDeclaredAdult: false };

    it('measures from the start of the year served', () => {
        expect(validFrom.toISOString().slice(0, 10)).toBe('2024-06-01');
    });

    it('is current on the edge, not current a day before, and no check without a date', () => {
        expect(positionCheckStanding({ ...adult, lastBackgroundCheck: new Date('2024-06-01') }, validFrom)).toBe('CURRENT');
        expect(positionCheckStanding({ ...adult, lastBackgroundCheck: new Date('2024-05-31') }, validFrom)).toBe('NOT_CURRENT');
        expect(positionCheckStanding({ ...adult, lastBackgroundCheck: null }, validFrom)).toBe('NO_CHECK');
    });

    it('never counts a holder with no age on file as current, whatever the check date', () => {
        const current = new Date('2025-01-01');
        expect(positionCheckStanding({ dateOfBirth: null, isDeclaredAdult: false, lastBackgroundCheck: current }, validFrom)).toBe('NO_AGE');
        expect(positionCheckStanding({ dateOfBirth: null, isDeclaredAdult: false, lastBackgroundCheck: null }, validFrom)).toBe('NO_AGE');
        expect(positionCheckStanding({ dateOfBirth: null, isDeclaredAdult: true, lastBackgroundCheck: current }, validFrom)).toBe('CURRENT');
    });
});

describe('positionHolders', () => {
    const boundary = new Date('2000-09-01');
    const today = new Date('2026-10-01');
    const check = new Date('2026-01-01');
    const people = [
        { id: 1, name: 'No Age', householdId: 1, dateOfBirth: null, isDeclaredAdult: false, lastBackgroundCheck: check },
        { id: 2, name: 'Declared', householdId: 1, dateOfBirth: null, isDeclaredAdult: true, lastBackgroundCheck: check },
        { id: 3, name: 'Adult', householdId: 1, dateOfBirth: new Date('1990-01-01'), isDeclaredAdult: false, lastBackgroundCheck: check },
        { id: 5, name: 'Ageless Admin', householdId: 1, dateOfBirth: null, isDeclaredAdult: false, lastBackgroundCheck: check },
        { id: 4, name: 'Youth', householdId: 1, dateOfBirth: new Date('2015-01-01'), isDeclaredAdult: false, lastBackgroundCheck: check },
    ];
    const none = { findMany: async () => [] };
    const db = {
        programVolunteer: none,
        program: none,
        programAdministrator: { findMany: async () => [{ personId: 5, program: { name: 'Robotics', appliesToYear: 2026 } }] },
        programInstance: none,
        budgetOwner: none,
        budgetOwnerTreasurer: none,
        toolStatus: none,
        personRole: { findMany: async () => people.filter((p) => p.id !== 5).map((p) => ({ personId: p.id, role: 'KEYHOLDER' })) },
        person: { findMany: async () => people },
    } as unknown as DbClient;

    it('lists no age on file as NO_AGE, administrators too, a declared or known adult as current, and leaves a known youth out', async () => {
        const rows = await positionHolders(db, boundary, 27, today, false);
        expect(rows.map((r) => [r.name, r.standing])).toEqual([
            ['No Age', 'NO_AGE'],
            ['Declared', 'CURRENT'],
            ['Adult', 'CURRENT'],
            ['Ageless Admin', 'NO_AGE'],
        ]);
    });

    describe('with an undecided rejection', () => {
        const review = (id: number, subjectPersonId: number, status: string) => ({ id, subjectPersonId, status, bgConsentAt: check });
        const reviews = [review(11, 1, 'BLOCKED'), review(12, 2, 'PENDING_BG_REVIEW'), review(13, 3, 'PENDING_BG_REVIEW'), review(14, 4, 'BLOCKED')];
        const findReviews = jest.fn(async () => reviews);
        const disputedDb = {
            ...db,
            orgMembershipProcess: { findMany: findReviews },
            auditLog: { findMany: async () => [{ affectedEntityId: 12, oldData: { status: 'BLOCKED' }, newData: { action: 'board reset' } }] },
        } as unknown as DbClient;
        beforeEach(() => findReviews.mockClear());

        it('tells a viewer who reviews checks, over a current check or no age, blocked or sent back, in one read', async () => {
            const rows = await positionHolders(disputedDb, boundary, 27, today, true);
            expect(rows.map((r) => [r.name, r.standing])).toEqual([
                ['No Age', 'BOARD_DECISION_NEEDED'],
                ['Declared', 'BOARD_DECISION_NEEDED'],
                ['Adult', 'CURRENT'],
                ['Ageless Admin', 'NO_AGE'],
            ]);
            expect(findReviews).toHaveBeenCalledTimes(1);
        });

        it('gives any other viewer exactly the rows they would get with no rejection', async () => {
            expect(await positionHolders(disputedDb, boundary, 27, today, false)).toEqual(await positionHolders(db, boundary, 27, today, false));
            expect(findReviews).not.toHaveBeenCalled();
        });
    });
});
