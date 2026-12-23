/**
 * @jest-environment node
 *
 * GET /api/system-status/health lists 30 of the organisation's calendar days, not UTC
 * days. withAuth is a passthrough and the per-day query is mocked; the query itself runs
 * against a real database in systemStatusHealthAPI.integration.test.ts.
 */
jest.mock('@/lib/auth', () => ({
    withAuth: (_opts: unknown, handler: (req: Request) => unknown) => handler,
}));

jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        $queryRaw: jest.fn(),
        systemMetricLog: { deleteMany: jest.fn() },
        appSettings: { findUnique: jest.fn().mockResolvedValue({ timezone: 'America/Chicago', locale: 'en-US' }) },
    },
}));

import type { NextRequest } from 'next/server';
import { GET } from '../route';
import prisma from '@/lib/prisma';

interface DayStat {
    date: string;
    count: number;
    median: number;
}

const daysAt = async (now: string, measuredDay: string): Promise<DayStat[]> => {
    jest.useFakeTimers().setSystemTime(new Date(now));
    (prisma.$queryRaw as jest.Mock).mockResolvedValue([{ date: measuredDay, count: 1, median: 119.6, p90: 120, p99: 120 }]);
    const res = await GET(new Request('http://localhost/api/system-status/health') as unknown as NextRequest);
    return (await res.json()).days;
};

afterEach(() => {
    jest.useRealTimers();
});

describe('GET /api/system-status/health day buckets', () => {
    it.each([
        ['summer evening, 7:30 PM CDT', '2026-07-24T00:30:00.000Z', '2026-07-23', '2026-06-24'],
        ['winter evening, 11:30 PM CST', '2026-01-15T05:30:00.000Z', '2026-01-14', '2025-12-16'],
    ])('ends the window on the org day of a %s', async (_name, now, orgDay, firstDay) => {
        const days = await daysAt(now, orgDay);

        expect(days).toHaveLength(30);
        expect(days[0].date).toBe(firstDay);
        expect(days[29]).toMatchObject({ date: orgDay, count: 1, median: 120 });
    });

    it('keeps 30 consecutive days across a clock change', async () => {
        const days = await daysAt('2026-03-20T00:30:00.000Z', '2026-03-19');

        expect(days[0].date).toBe('2026-02-18');
        expect(days[29].date).toBe('2026-03-19');
        expect(new Set(days.map((d) => d.date)).size).toBe(30);
    });

    it('asks for the last 30 days only and deletes nothing', async () => {
        await daysAt('2026-07-24T00:30:00.000Z', '2026-07-23');

        expect((prisma.$queryRaw as jest.Mock).mock.lastCall).toContain('2026-06-24T00:30:00.000Z');
        expect(prisma.systemMetricLog.deleteMany).not.toHaveBeenCalled();
    });
});
