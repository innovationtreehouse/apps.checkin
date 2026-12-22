import { NextResponse } from "next/server";
import { logger } from "@/lib/logger";
import prisma from "@/lib/prisma";
import { withAuth } from "@/lib/auth";
import { apiError } from "@/lib/api-response";
import { calendarDayIn } from "@/lib/time";
import { resolveDisplayTimezone } from "@/lib/appSettings";

interface DayPercentiles {
    date: string;
    count: number;
    median: number;
    p90: number;
    p99: number;
}

export const GET = withAuth(
    { roles: ['isSysadmin', 'isBoardMember', 'isKeyholder'] },
    async () => {
        try {
            const thirtyDaysAgo = new Date();
            thirtyDaysAgo.setUTCDate(thirtyDaysAgo.getUTCDate() - 30);

            const timeZone = await resolveDisplayTimezone();
            // "timestamp" is a naive UTC timestamp: read it as UTC, then take its day in the org's zone.
            const rows = await prisma.$queryRaw<DayPercentiles[]>`
                SELECT to_char("timestamp" AT TIME ZONE 'UTC' AT TIME ZONE ${timeZone}::text, 'YYYY-MM-DD') AS date,
                       count(*)::int AS count,
                       percentile_cont(0.5) WITHIN GROUP (ORDER BY value) AS median,
                       percentile_cont(0.9) WITHIN GROUP (ORDER BY value) AS p90,
                       percentile_cont(0.99) WITHIN GROUP (ORDER BY value) AS p99
                FROM "SystemMetricLog"
                WHERE metric = 'scan_response_time'
                  AND "timestamp" >= (${thirtyDaysAgo.toISOString()}::timestamptz AT TIME ZONE 'UTC')
                GROUP BY 1`;
            const byDay = new Map(rows.map((row) => [row.date, row]));

            const today = calendarDayIn(new Date(), timeZone);
            const dailyStats = Array.from({ length: 30 }, (_, i) => {
                const day = new Date(today);
                day.setUTCDate(day.getUTCDate() - (29 - i));
                const date = day.toISOString().split('T')[0];
                const row = byDay.get(date);
                return {
                    date,
                    count: row?.count ?? 0,
                    median: Math.round(row?.median ?? 0),
                    p90: Math.round(row?.p90 ?? 0),
                    p99: Math.round(row?.p99 ?? 0),
                };
            });

            prisma.systemMetricLog
                .deleteMany({
                    where: {
                        timestamp: {
                            lt: thirtyDaysAgo,
                        },
                    },
                })
                .catch((err: unknown) => logger.error("Failed to delete old system metrics:", err));

            return NextResponse.json({
                days: dailyStats
            });
        } catch (error) {
            logger.error("Failed to fetch system health metrics:", error);
            return apiError("Internal Server Error", 500);
        }
    }
);
