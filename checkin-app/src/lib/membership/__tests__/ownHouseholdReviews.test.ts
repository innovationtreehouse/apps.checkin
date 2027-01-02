/**
 * @jest-environment node
 */
import type { DbClient } from '@/lib/db-client';
import { ownHouseholdProcesses } from '../ownHouseholdReviews';

const client = (householdId: number | null, rows: { id: number; kind: string }[] = []) => {
    const findMany = jest.fn().mockResolvedValue(rows);
    const db = { person: { findUnique: jest.fn().mockResolvedValue(householdId === null ? null : { householdId }) }, orgMembershipProcess: { findMany } } as unknown as DbClient;
    return { db, findMany };
};

it("splits the household's check reviews from its other processes", async () => {
    const { db, findMany } = client(7, [{ id: 1, kind: 'PERSON_BG' }, { id: 2, kind: 'INITIAL' }, { id: 3, kind: 'PERSON_AGREEMENT' }]);
    expect(await ownHouseholdProcesses(db, 5)).toEqual({ householdId: 7, reviews: [1], all: [1, 2, 3] });
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { OR: [{ subjectPerson: { householdId: 7 } }, { requestedForHouseholdId: 7 }, { orgMembership: { householdId: 7 } }] },
    }));
});

it('is empty for a viewer who resolves to nobody', async () => {
    const { db, findMany } = client(null);
    expect(await ownHouseholdProcesses(db, 5)).toEqual({ householdId: null, reviews: [], all: [] });
    expect(findMany).not.toHaveBeenCalled();
});
