/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * @jest-environment node
 */
import { APP_TIMEZONE } from '@/lib/time';
import type { DbClient } from '@/lib/db-client';

jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: { appSettings: { findUnique: jest.fn() } },
}));

describe('getAppSettings', () => {
    it('reads a missing row as the defaults, through a client that can only read', async () => {
        jest.resetModules();
        require('@/lib/prisma').default.appSettings.findUnique.mockResolvedValue(null);
        await expect(require('@/lib/appSettings').getAppSettings()).resolves.toEqual({ timezone: APP_TIMEZONE, locale: 'en-US' });
    });
});

describe('resolveDisplayTimezone', () => {
    // The TTL cache is module state, so each case gets a fresh module — and with it
    // a fresh prisma mock, since resetModules re-runs the factory above.
    let resolveDisplayTimezone: () => Promise<string>;
    let findUnique: jest.Mock;
    beforeEach(() => {
        jest.resetModules();
        findUnique = require('@/lib/prisma').default.appSettings.findUnique;
        resolveDisplayTimezone = require('@/lib/appSettings').resolveDisplayTimezone;
    });
    afterEach(() => jest.useRealTimers());

    it('resolves the org timezone from the settings row', async () => {
        findUnique.mockResolvedValue({ timezone: 'Asia/Tokyo', locale: 'en-US' });
        await expect(resolveDisplayTimezone()).resolves.toBe('Asia/Tokyo');
    });

    it('reuses the resolved zone rather than querying per page render', async () => {
        findUnique.mockResolvedValue({ timezone: 'Asia/Tokyo', locale: 'en-US' });
        await resolveDisplayTimezone();
        await resolveDisplayTimezone();
        expect(findUnique).toHaveBeenCalledTimes(1);
    });

    it('falls back to the last known zone when the database is unreachable', async () => {
        findUnique.mockResolvedValueOnce({ timezone: 'Asia/Tokyo', locale: 'en-US' });
        await resolveDisplayTimezone();
        jest.useFakeTimers().setSystemTime(Date.now() + 120_000); // past the TTL
        findUnique.mockRejectedValue(new Error('database is starting up'));
        await expect(resolveDisplayTimezone()).resolves.toBe('Asia/Tokyo');
    });

    it('falls back to APP_TIMEZONE when nothing has ever resolved', async () => {
        findUnique.mockRejectedValue(new Error('database is starting up'));
        await expect(resolveDisplayTimezone()).resolves.toBe(APP_TIMEZONE);
    });
});

describe('orgToday', () => {
    let orgToday: (now?: Date, db?: DbClient) => Promise<Date>;
    let findUnique: jest.Mock;
    beforeEach(() => {
        jest.resetModules();
        findUnique = require('@/lib/prisma').default.appSettings.findUnique;
        orgToday = require('@/lib/appSettings').orgToday;
    });

    // 11:30 PM on the 11th in Chicago, 12:30 AM on the 12th in New York.
    const instant = new Date('2026-10-12T04:30:00Z');

    it("takes today's day from the org's configured zone", async () => {
        findUnique.mockResolvedValue({ timezone: 'America/New_York', locale: 'en-US' });
        expect((await orgToday(instant)).toISOString()).toBe('2026-10-12T00:00:00.000Z');
    });

    it('falls back to APP_TIMEZONE when the settings row cannot be read', async () => {
        findUnique.mockRejectedValue(new Error('database is starting up'));
        expect((await orgToday(instant)).toISOString()).toBe('2026-10-11T00:00:00.000Z');
    });

    describe('with a transaction client', () => {
        const txWith = (read: jest.Mock) => ({ appSettings: { findUnique: read } });

        it('reads the zone through the given client alone', async () => {
            const tx = txWith(jest.fn().mockResolvedValue({ timezone: 'America/New_York' }));
            expect((await orgToday(instant, tx as unknown as DbClient)).toISOString()).toBe('2026-10-12T00:00:00.000Z');
            expect(tx.appSettings.findUnique).toHaveBeenCalledWith({ where: { id: 1 }, select: { timezone: true } });
            expect(findUnique).not.toHaveBeenCalled();
        });

        it('falls back to APP_TIMEZONE when the row is missing', async () => {
            const tx = txWith(jest.fn().mockResolvedValue(null));
            expect((await orgToday(instant, tx as unknown as DbClient)).toISOString()).toBe('2026-10-11T00:00:00.000Z');
            expect(findUnique).not.toHaveBeenCalled();
        });
    });
});
