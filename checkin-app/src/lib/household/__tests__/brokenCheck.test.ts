/**
 * @jest-environment node
 */
import prisma from '@/lib/prisma';
import { brokenHouseholdsCheck } from '../brokenCheck';
import { BROKEN_HOUSEHOLD_WHERE } from '../filters';

describe('brokenHouseholdsCheck', () => {
    it('is ok and reads zero when every household with members has a lead', async () => {
        prisma.household.count = jest.fn().mockResolvedValue(0);
        expect(await brokenHouseholdsCheck()).toEqual({
            id: 'households-without-lead',
            label: 'Households with members but no lead',
            ok: true,
            detail: '0 households',
        });
        expect(prisma.household.count).toHaveBeenCalledWith({ where: BROKEN_HOUSEHOLD_WHERE });
    });

    it('fails and names the repair page when a household has members but no lead', async () => {
        prisma.household.count = jest.fn().mockResolvedValue(1);
        const row = await brokenHouseholdsCheck();
        expect(row.ok).toBe(false);
        expect(row.detail).toBe('1 household. Give each a lead on Membership Audit › Broken Households.');
    });

    it('fails, naming the error, when the count cannot be read', async () => {
        prisma.household.count = jest.fn().mockRejectedValue(new Error('db down'));
        const row = await brokenHouseholdsCheck();
        expect(row.ok).toBe(false);
        expect(row.detail).toBe('Could not count them: db down.');
    });
});
