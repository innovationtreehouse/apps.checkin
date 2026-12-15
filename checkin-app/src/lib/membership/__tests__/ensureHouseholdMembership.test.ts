/**
 * @jest-environment node
 */
import type { DbClient } from '@/lib/db-client';
import { ensureHouseholdMembership } from '@/lib/membership/householdStatus';

describe('ensureHouseholdMembership', () => {
    afterEach(() => jest.useRealTimers());

    it("stamps memberSince with the org's day for a join after UTC midnight that is still the previous evening locally", async () => {
        // 02:00 UTC on Dec 8 is 20:00 on Dec 7 in America/Chicago.
        jest.useFakeTimers().setSystemTime(new Date('2026-12-08T02:00:00.000Z'));
        const createMany = jest.fn().mockResolvedValue({ count: 1 });
        const tx = {
            $queryRaw: jest.fn().mockResolvedValue([{ archivedAt: null }]),
            appSettings: { findUnique: jest.fn().mockResolvedValue({ timezone: 'America/Chicago' }) },
            orgMembership: {
                createMany,
                findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 1, status: 'NONE' }),
            },
        };

        await ensureHouseholdMembership(tx as unknown as DbClient, 42);

        expect(createMany).toHaveBeenCalledWith({
            data: { householdId: 42, memberSince: new Date('2026-12-07T00:00:00.000Z') },
            skipDuplicates: true,
        });
    });
});
