/**
 * @jest-environment node
 */
import prisma from '@/lib/prisma';
import { noAgeCheck } from '../noAgeCheck';

const counts = (leads: number, nonLeads: number, households: number) => {
    prisma.person.count = jest.fn().mockImplementation(({ where }) => Promise.resolve(where.isHouseholdLead ? leads : nonLeads));
    prisma.household.count = jest.fn().mockResolvedValue(households);
};

const LIVE = { household: { archivedAt: null } };
const NO_AGE = { dateOfBirth: null, isDeclaredAdult: false };

describe('noAgeCheck', () => {
    it('is ok and reads zero when everyone has an age on file', async () => {
        counts(0, 0, 0);
        expect(await noAgeCheck()).toEqual({
            id: 'people-without-age',
            label: 'People with no birth date and no over-25',
            ok: true,
            detail: '0 household leads and 0 non-leads, in 0 households',
        });
        expect(prisma.person.count).toHaveBeenCalledWith({ where: { ...LIVE, ...NO_AGE, isHouseholdLead: true } });
        expect(prisma.person.count).toHaveBeenCalledWith({ where: { ...LIVE, ...NO_AGE, isHouseholdLead: false } });
        expect(prisma.household.count).toHaveBeenCalledWith({ where: { householdMembers: { some: NO_AGE } } });
    });

    it('fails with leads, non-leads and households split out when someone has no age', async () => {
        counts(1, 3, 2);
        const row = await noAgeCheck();
        expect(row.ok).toBe(false);
        expect(row.detail).toBe("1 household lead and 3 non-leads, in 2 households. Each is asked at their own or their lead's next sign-in.");
        expect(row.href).toBe('/membership-ops/people?filter=noAge');
    });

    it('fails, naming the error, when the count cannot be read', async () => {
        prisma.person.count = jest.fn().mockRejectedValue(new Error('db down'));
        prisma.household.count = jest.fn().mockResolvedValue(0);
        const row = await noAgeCheck();
        expect(row.ok).toBe(false);
        expect(row.detail).toBe('Could not count them: db down.');
    });
});
