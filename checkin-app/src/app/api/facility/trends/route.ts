import { logger, logBackendError } from "@/lib/logger";
import prisma from "@/lib/prisma";
import type { Prisma } from "@/generated/prisma/client";
import { getAppSettings } from "@/lib/appSettings";
import { handler, ApiResponseError, badRequest } from "@/security/handler";
import { toZonedTime } from "date-fns-tz";
import { calendarDayIn } from "@/lib/time";
import { getPeriodStart, type PeriodType } from "@/lib/timePeriods";

function getHoursBetween(arrived: Date, departed: Date | null): number {
    if (!departed) return 0;
    return (departed.getTime() - arrived.getTime()) / (1000 * 60 * 60);
}

function formatPeriodLabel(date: Date, period: PeriodType, locale: string, timeZone: string): string {
    const d = toZonedTime(date, timeZone);
    if (period === "week") {
        const end = new Date(d);
        end.setDate(end.getDate() + 6);
        return `${d.toLocaleDateString(locale, { month: "short", day: "numeric" })} – ${end.toLocaleDateString(locale, { month: "short", day: "numeric", year: "numeric" })}`;
    } else if (period === "month") {
        return d.toLocaleDateString(locale, { month: "long", year: "numeric" });
    } else if (period === "quarter") {
        const q = Math.floor(d.getMonth() / 3) + 1;
        return `Q${q} ${d.getFullYear()}`;
    } else {
        return `${d.getFullYear()}`;
    }
}

/** Complete periods shown before the current one. */
const PAST_PERIODS: Record<PeriodType, number> = { week: 13, month: 12, quarter: 8, year: 5 };

export interface TrendBucket {
    label: string;
    periodStart: string;
    uniqueNotEnrolled: number;
    uniqueParticipants: number;
    totalNotEnrolledHours: number;
    totalParticipantHours: number;
    structuredHours: number;
    unstructuredHours: number;
    // Hours only, keyed by arrivedVia (or "UNSPECIFIED"). One person can carry
    // both a scan and a roster mark in the same bucket, so this is NOT a
    // decomposition of uniqueNotEnrolled/uniqueParticipants — those stay whole.
    bySource: Record<string, number>;
}

export const GET = handler(
    'GET /api/facility/trends',
    async ({ req }) => {
        try {
            const url = new URL(req.url);
            const period = (url.searchParams.get("period") || "month") as PeriodType;
            const programIdParam = url.searchParams.get("programId");
            const programId = programIdParam ? parseInt(programIdParam, 10) : null;

            if (!["week", "month", "quarter", "year"].includes(period)) {
                throw badRequest("Invalid period. Use week, month, quarter, or year.");
            }

            const { locale, timezone } = await getAppSettings();

            const since = getPeriodStart(new Date(), period, timezone, PAST_PERIODS[period]);

            const whereClause: Prisma.VisitWhereInput = {
                arrivedAt: { gte: since },
                departedAt: { not: null },
                deletedAt: null,
                // Every completed visit counts, whatever recorded it. The only
                // exclusions: an open visit has no duration to sum, and a deleted
                // visit did not happen.
            };

            if (programId) {
                whereClause.event = { programId };
            }

            const visits = await prisma.visit.findMany({
                where: whereClause,
                select: { personId: true, arrivedAt: true, departedAt: true, associatedEventId: true, arrivedVia: true },
                orderBy: { arrivedAt: "asc" },
            });

            // "Participant" means enrolled in a program when the visit began, not an age
            // proxy: in the picked program, or in any program for the aggregate view.
            const places = await prisma.programParticipant.findMany({
                where: {
                    ...(programId ? { programId } : {}),
                    OR: [{ status: "ACTIVE" }, { status: "WITHDRAWN", endedAt: { gt: since } }],
                },
                select: { personId: true, endedAt: true, program: { select: { startAt: true, endAt: true } } },
            });
            const placesByPerson = new Map<number, typeof places>();
            for (const place of places) {
                placesByPerson.set(place.personId, [...(placesByPerson.get(place.personId) ?? []), place]);
            }
            // No join date is recorded, so a place counts from its program's first day.
            // endedAt is null on an active place.
            const wasEnrolledAt = (personId: number, arrivedAt: Date): boolean => {
                const day = calendarDayIn(arrivedAt, timezone);
                return (placesByPerson.get(personId) ?? []).some(({ endedAt, program }) =>
                    program.startAt <= day && day <= program.endAt && (endedAt === null || endedAt > arrivedAt));
            };

            // Over the whole range; a person can be on both sides, for different visits.
            const allNotEnrolledIds = new Set<number>();
            const allParticipantIds = new Set<number>();

            const bucketMap = new Map<string, {
                label: string;
                periodStart: Date;
                notEnrolledIds: Set<number>;
                participantIds: Set<number>;
                notEnrolledHours: number;
                participantHours: number;
                structuredHours: number;
                unstructuredHours: number;
                bySource: Record<string, number>;
            }>();

            for (const visit of visits) {
                const periodStart = getPeriodStart(visit.arrivedAt, period, timezone);
                const key = periodStart.toISOString();

                if (!bucketMap.has(key)) {
                    bucketMap.set(key, {
                        label: formatPeriodLabel(periodStart, period, locale, timezone),
                        periodStart,
                        notEnrolledIds: new Set(),
                        participantIds: new Set(),
                        notEnrolledHours: 0,
                        participantHours: 0,
                        structuredHours: 0,
                        unstructuredHours: 0,
                        bySource: {},
                    });
                }

                const bucket = bucketMap.get(key)!;
                const hours = getHoursBetween(visit.arrivedAt, visit.departedAt);

                if (wasEnrolledAt(visit.personId, visit.arrivedAt)) {
                    bucket.participantIds.add(visit.personId);
                    allParticipantIds.add(visit.personId);
                    bucket.participantHours += hours;
                } else {
                    bucket.notEnrolledIds.add(visit.personId);
                    allNotEnrolledIds.add(visit.personId);
                    bucket.notEnrolledHours += hours;
                }

                if (visit.associatedEventId != null) {
                    bucket.structuredHours += hours;
                } else {
                    bucket.unstructuredHours += hours;
                }

                // Reporting axis only: decomposes hours, not people (see bySource
                // comment on TrendBucket above).
                const source = visit.arrivedVia ?? "UNSPECIFIED";
                bucket.bySource[source] = (bucket.bySource[source] ?? 0) + hours;
            }

            const buckets: TrendBucket[] = Array.from(bucketMap.values())
                .sort((a, b) => a.periodStart.getTime() - b.periodStart.getTime())
                .map(b => ({
                    label: b.label,
                    periodStart: b.periodStart.toISOString(),
                    uniqueNotEnrolled: b.notEnrolledIds.size,
                    uniqueParticipants: b.participantIds.size,
                    totalNotEnrolledHours: Math.round(b.notEnrolledHours * 10) / 10,
                    totalParticipantHours: Math.round(b.participantHours * 10) / 10,
                    structuredHours: Math.round(b.structuredHours * 10) / 10,
                    unstructuredHours: Math.round(b.unstructuredHours * 10) / 10,
                    bySource: Object.fromEntries(
                        Object.entries(b.bySource).map(([source, hours]) => [source, Math.round(hours * 10) / 10])
                    ),
                }));

            // Accumulate raw, round once — per-step rounding drifts across buckets.
            const bySourceTotals: Record<string, number> = {};
            for (const b of buckets) {
                for (const [source, hours] of Object.entries(b.bySource)) {
                    bySourceTotals[source] = (bySourceTotals[source] ?? 0) + hours;
                }
            }
            for (const source of Object.keys(bySourceTotals)) {
                bySourceTotals[source] = Math.round(bySourceTotals[source] * 10) / 10;
            }

            const totals: TrendBucket = {
                label: "Total",
                periodStart: "",
                uniqueNotEnrolled: allNotEnrolledIds.size,
                uniqueParticipants: allParticipantIds.size,
                totalNotEnrolledHours: Math.round(buckets.reduce((s, b) => s + b.totalNotEnrolledHours, 0) * 10) / 10,
                totalParticipantHours: Math.round(buckets.reduce((s, b) => s + b.totalParticipantHours, 0) * 10) / 10,
                structuredHours: Math.round(buckets.reduce((s, b) => s + b.structuredHours, 0) * 10) / 10,
                unstructuredHours: Math.round(buckets.reduce((s, b) => s + b.unstructuredHours, 0) * 10) / 10,
                bySource: bySourceTotals,
            };

            return { FacilityTrends: { buckets, totals, period } };
        } catch (error) {
            if (error instanceof ApiResponseError) throw error;
            logger.error("Trends API error:", error);
            await logBackendError(error, "GET /api/facility/trends");
            throw new ApiResponseError(500, "Internal Server Error");
        }
    }
);
