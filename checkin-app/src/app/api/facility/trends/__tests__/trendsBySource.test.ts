/**
 * @jest-environment node
 *
 * `bySource` decomposes a bucket's HOURS by `arrivedVia`, alongside
 * the existing not-enrolled/participant and structured/unstructured splits. It must
 * never decompose unique-people counts — one person can carry more than one
 * source in the same bucket (a scan AND a roster mark), so per-source unique
 * counts would not sum to `uniqueNotEnrolled`/`uniqueParticipants`.
 */

import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { GET } from "@/app/api/facility/trends/route";
import type { TrendBucket } from "@/app/api/facility/trends/route";

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/verify-kiosk", () => ({
    getKioskPublicKeys: jest.fn(() => []),
    verifyKioskSignature: jest.fn(() => ({ ok: false })),
}));
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        appSettings: { findUnique: jest.fn() },
        visit: { findMany: jest.fn() },
        programParticipant: { findMany: jest.fn() },
    },
}));

const mockSession = getServerSession as jest.Mock;
const mockSettings = prisma.appSettings.findUnique as unknown as jest.Mock;
const mockVisits = prisma.visit.findMany as unknown as jest.Mock;
const mockEnrollments = prisma.programParticipant.findMany as unknown as jest.Mock;

beforeEach(() => {
    jest.clearAllMocks();
    mockSession.mockResolvedValue({ user: { id: 1, isSysadmin: true } });
    mockSettings.mockResolvedValue({ timezone: "America/New_York", locale: "en-US" });
    mockEnrollments.mockResolvedValue([]);
});

function visit(personId: number, arrivedVia: string | null, hours: number) {
    const arrivedAt = new Date("2026-03-10T15:00:00.000Z");
    return {
        personId,
        arrivedAt,
        departedAt: new Date(arrivedAt.getTime() + hours * 60 * 60 * 1000),
        associatedEventId: null,
        arrivedVia,
    };
}

async function fetchBucket(): Promise<TrendBucket> {
    // person 3 carries TWO sources in the same bucket (SCANNER and LEAD_MARKED) —
    // the case the issue calls out where per-source people counts would double-count.
    mockVisits.mockResolvedValue([
        visit(1, "SCANNER", 2),
        visit(2, "WEB", 1),
        visit(3, "SCANNER", 1),
        visit(3, "LEAD_MARKED", 1),
        visit(4, null, 0.5),
    ]);
    const res = await GET(new Request("http://localhost/api/facility/trends?period=month") as unknown as NextRequest);
    const body = await res.json();
    expect(body.buckets).toHaveLength(1);
    return body.buckets[0];
}

describe("GET /api/facility/trends — bySource", () => {
    it("sums bySource hours to the bucket total", async () => {
        const bucket = await fetchBucket();

        expect(bucket.bySource).toEqual({
            SCANNER: 3, // person 1 (2h) + person 3 (1h)
            WEB: 1,
            LEAD_MARKED: 1,
            UNSPECIFIED: 0.5,
        });

        const bySourceSum = Object.values(bucket.bySource).reduce((s, h) => s + h, 0);
        const bucketTotal = bucket.totalNotEnrolledHours + bucket.totalParticipantHours;
        expect(bySourceSum).toBeCloseTo(bucketTotal, 5);
        expect(bySourceSum).toBeCloseTo(bucket.structuredHours + bucket.unstructuredHours, 5);
    });

    it("does not decompose unique-people counts by source", async () => {
        const bucket = await fetchBucket();

        // Person 3 has both a SCANNER and a LEAD_MARKED visit here; if unique counts
        // were summed per-source they would double-count that person (SCANNER 2 +
        // LEAD_MARKED 1 + WEB 1 = 4). The real count stays whole at 4 unique people —
        // no double-counting, and no per-source count field exists at all.
        expect(bucket.uniqueNotEnrolled).toBe(4);
        expect(bucket.uniqueParticipants).toBe(0);

        // bySource values are hours (numbers) only — never a people count or an object.
        for (const value of Object.values(bucket.bySource)) {
            expect(typeof value).toBe("number");
        }
        expect(bucket).not.toHaveProperty("uniqueNotEnrolledBySource");
        expect(bucket).not.toHaveProperty("uniqueParticipantsBySource");
        expect(bucket).not.toHaveProperty("bySourcePeople");
    });
});

it('selects only the visit columns the buckets read', async () => {
    await fetchBucket();
    const args = mockVisits.mock.calls[0][0];
    expect(args).not.toHaveProperty('include');
    expect(Object.keys(args.select).sort()).toEqual(['arrivedAt', 'arrivedVia', 'associatedEventId', 'departedAt', 'personId']);
});

describe("GET /api/facility/trends lookback", () => {
    const NOW = Date.parse("2026-06-15T12:00:00.000Z");
    const DAY_MS = 24 * 60 * 60 * 1000;

    afterEach(() => jest.restoreAllMocks());

    it.each([
        ["week", 3],
        ["month", 12],
        ["quarter", 24],
        ["year", 60],
    ])("counts visits of the last %s-view window (%i months of 30 days) and none older", async (period, months) => {
        jest.spyOn(Date, "now").mockReturnValue(NOW);
        const windowStart = NOW - months * 30 * DAY_MS;
        const stored = [
            { ...visit(1, "SCANNER", 1), arrivedAt: new Date(windowStart - 1), departedAt: new Date(windowStart + DAY_MS / 24) },
            { ...visit(2, "SCANNER", 1), arrivedAt: new Date(windowStart), departedAt: new Date(windowStart + DAY_MS / 12) },
        ];
        mockVisits.mockImplementation(async ({ where }: { where: { arrivedAt: { gte: Date } } }) =>
            stored.filter((v) => v.arrivedAt >= where.arrivedAt.gte));

        const res = await GET(new Request(`http://localhost/api/facility/trends?period=${period}`) as unknown as NextRequest);
        const { totals } = await res.json();

        expect(totals.uniqueNotEnrolled).toBe(1);
        expect(totals.totalNotEnrolledHours).toBe(2);
    });
});

describe("GET /api/facility/trends gate", () => {
    it("refuses an anonymous caller with 401", async () => {
        mockSession.mockResolvedValue(null);
        const res = await GET(new Request("http://localhost/api/facility/trends") as unknown as NextRequest);
        expect(res.status).toBe(401);
        expect(mockVisits).not.toHaveBeenCalled();
    });

    it("refuses a caller who is neither sysadmin, board nor operations with 403", async () => {
        mockSession.mockResolvedValue({ user: { id: 9, isKeyholder: true } });
        const res = await GET(new Request("http://localhost/api/facility/trends") as unknown as NextRequest);
        expect(res.status).toBe(403);
        expect(mockVisits).not.toHaveBeenCalled();
    });
});
