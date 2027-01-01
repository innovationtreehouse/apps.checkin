/**
 * @jest-environment node
 */
import type { DbClient } from '@/lib/db-client';
import { peopleNamed, possibleAdultsNamed } from '@/lib/person/sameName';

jest.mock('@/lib/appSettings', () => ({ orgToday: jest.fn().mockResolvedValue(new Date('2026-12-12')) }));

const findMany = jest.fn();
const db = { person: { findMany } } as unknown as DbClient;
const row = (id: number, name: string, age: Record<string, unknown> = { isDeclaredAdult: true }) =>
    ({ id, name, email: null, dateOfBirth: null, isDeclaredAdult: false, ageToCome: null, household: { name: 'H' }, ...age });

beforeEach(() => findMany.mockReset());

it('matches whole names, ignoring case and extra spaces', async () => {
    findMany.mockResolvedValue([row(1, 'Dana Field'), row(2, 'dana  FIELD '), row(3, 'Dana Fielding'), row(4, 'Field Dana')]);
    expect((await peopleNamed(db, '  DANA   field ')).map((p) => p.id)).toEqual([1, 2]);
    expect(findMany.mock.calls[0][0].where).toEqual({
        household: { archivedAt: null },
        AND: [{ name: { contains: 'dana', mode: 'insensitive' } }, { name: { contains: 'field', mode: 'insensitive' } }],
    });
});

it('looks only in the household given', async () => {
    findMany.mockResolvedValue([row(1, 'Dana Field')]);
    expect(await peopleNamed(db, 'Dana Field', 70)).toHaveLength(1);
    expect(findMany.mock.calls[0][0].where).toMatchObject({ householdId: 70, household: { archivedAt: null } });
});

it('matches nobody for a blank name, without a query', async () => {
    expect(await peopleNamed(db, '  ')).toEqual([]);
    expect(findMany).not.toHaveBeenCalled();
});

it('tells known adults from people with no age on file, and leaves out known children', async () => {
    findMany.mockResolvedValue([row(1, 'Dana Field'), row(2, 'Dana Field', { dateOfBirth: new Date('2015-01-01') }), row(3, 'Dana Field', { ageToCome: 'CHILD' }), row(4, 'Dana Field', {})]);
    expect(await possibleAdultsNamed(db, 'Dana Field')).toEqual([{ id: 1, name: 'Dana Field', isAdult: true }, { id: 4, name: 'Dana Field', isAdult: false }]);
});
