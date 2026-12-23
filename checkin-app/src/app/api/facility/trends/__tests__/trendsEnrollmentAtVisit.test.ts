/**
 * @jest-environment ./test/tzNodeEnvironment.mjs
 *
 * Each visit is judged by enrollment at the time it began, and the range starts at
 * the beginning of the oldest period shown. The process zone (America/Chicago)
 * differs from the org's (America/New_York), so a server-zone day or boundary fails.
 */

import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { pinTimezone } from "@/test-helpers/tz";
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

type Place = {
    programId: number;
    personId: number;
    status: "ACTIVE" | "PENDING" | "RESERVED" | "WITHDRAWN";
    endedAt: Date | null;
    program: { startAt: Date; endAt: Date };
};
type PlaceWhere = { programId?: number; OR: { status: string; endedAt?: { gt: Date } }[] };
type StoredVisit = {
    personId: number;
    arrivedAt: Date;
    departedAt: Date;
    associatedEventId: number | null;
    arrivedVia: string;
};

let storedPlaces: Place[] = [];
let storedVisits: StoredVisit[] = [];

const PROGRAM = { startAt: new Date("2026-02-01"), endAt: new Date("2026-02-28") };

function place(status: Place["status"], over: Partial<Place> = {}): Place {
    return { programId: 1, personId: 1, status, endedAt: null, program: PROGRAM, ...over };
}

/** A completed one-hour visit. */
function visit(arrivedAtIso: string, personId = 1): StoredVisit {
    const arrivedAt = new Date(arrivedAtIso);
    return { personId, arrivedAt, departedAt: new Date(arrivedAt.getTime() + 3_600_000), associatedEventId: null, arrivedVia: "SCANNER" };
}

async function trends(query = "period=month"): Promise<{ buckets: TrendBucket[]; totals: TrendBucket }> {
    const res = await GET(new Request(`http://localhost/api/facility/trends?${query}`) as unknown as NextRequest);
    expect(res.status).toBe(200);
    return res.json();
}

const sides = ({ uniqueParticipants, uniqueNotEnrolled, totalParticipantHours, totalNotEnrolledHours }: TrendBucket) =>
    ({ uniqueParticipants, uniqueNotEnrolled, totalParticipantHours, totalNotEnrolledHours });
const PARTICIPANT = { uniqueParticipants: 1, uniqueNotEnrolled: 0, totalParticipantHours: 1, totalNotEnrolledHours: 0 };
const NOT_ENROLLED = { uniqueParticipants: 0, uniqueNotEnrolled: 1, totalParticipantHours: 0, totalNotEnrolledHours: 1 };

function setNow(iso: string) {
    jest.useFakeTimers({ now: new Date(iso), doNotFake: ["nextTick", "setImmediate"] });
}

beforeEach(() => {
    jest.clearAllMocks();
    setNow("2026-03-20T16:00:00Z");
    storedPlaces = [];
    storedVisits = [];
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 1, isSysadmin: true } });
    (prisma.appSettings.findUnique as unknown as jest.Mock).mockResolvedValue({ timezone: "America/New_York", locale: "en-US" });
    (prisma.visit.findMany as unknown as jest.Mock).mockImplementation(
        async ({ where }: { where: { arrivedAt: { gte: Date } } }) => storedVisits.filter((v) => v.arrivedAt >= where.arrivedAt.gte));
    (prisma.programParticipant.findMany as unknown as jest.Mock).mockImplementation(
        async ({ where }: { where: PlaceWhere }) => storedPlaces.filter((p) =>
            (where.programId === undefined || p.programId === where.programId)
            && where.OR.some((c) => c.status === p.status && (!c.endedAt || (p.endedAt !== null && p.endedAt > c.endedAt.gt)))));
});

afterEach(() => jest.useRealTimers());

describe("GET /api/facility/trends — enrollment at the time of the visit", () => {
    pinTimezone();

    const MID = "2026-02-10T15:00:00Z";

    it.each<[string, Place, string, object]>([
        ["an active place", place("ACTIVE"), MID, PARTICIPANT],
        ["withdrew after the visit", place("WITHDRAWN", { endedAt: new Date("2026-02-10T15:00:01Z") }), MID, PARTICIPANT],
        ["withdrew as the visit began", place("WITHDRAWN", { endedAt: new Date(MID) }), MID, NOT_ENROLLED],
        ["withdrew before the visit", place("WITHDRAWN", { endedAt: new Date("2026-02-09T15:00:00Z") }), MID, NOT_ENROLLED],
        ["a pending place", place("PENDING"), MID, NOT_ENROLLED],
        ["a reserved place", place("RESERVED"), MID, NOT_ENROLLED],
        // Midnight in New York is 05:00Z.
        ["the last minute before the first day", place("ACTIVE"), "2026-02-01T04:59:00Z", NOT_ENROLLED],
        ["the first minute of the first day", place("ACTIVE"), "2026-02-01T05:00:00Z", PARTICIPANT],
        ["the last minute of the last day", place("ACTIVE"), "2026-03-01T04:59:00Z", PARTICIPANT],
        ["the first minute after the last day", place("ACTIVE"), "2026-03-01T05:00:00Z", NOT_ENROLLED],
    ])("judges %s", async (_case, held, arrivedAt, expected) => {
        storedPlaces = [held];
        storedVisits = [visit(arrivedAt)];

        const { buckets, totals } = await trends();

        expect(buckets.map(sides)).toEqual([expected]);
        expect(sides(totals)).toEqual(expected);
    });

    const SECOND = place("ACTIVE", { programId: 2, program: { startAt: new Date("2026-03-01"), endAt: new Date("2026-03-31") } });

    it("counts a place in any program when none is picked", async () => {
        storedPlaces = [place("WITHDRAWN", { endedAt: new Date("2026-02-05T15:00:00Z") }), SECOND];
        storedVisits = [visit("2026-02-03T15:00:00Z"), visit(MID), visit("2026-03-10T15:00:00Z")];

        const { buckets } = await trends();

        expect(buckets.map((b) => [b.totalParticipantHours, b.totalNotEnrolledHours])).toEqual([[1, 1], [1, 0]]);
    });

    it("counts only the picked program's places", async () => {
        storedPlaces = [place("ACTIVE"), SECOND];
        storedVisits = [visit("2026-03-10T15:00:00Z")];

        expect(sides((await trends("period=month&programId=1")).totals)).toEqual(NOT_ENROLLED);
        expect(sides((await trends("period=month&programId=2")).totals)).toEqual(PARTICIPANT);
    });

    it("counts a person once on each side, in a period and over the range", async () => {
        storedPlaces = [place("WITHDRAWN", { endedAt: new Date("2026-02-12T15:00:00Z") })];
        storedVisits = [
            visit("2026-02-10T15:00:00Z"), visit("2026-02-11T15:00:00Z"),
            visit("2026-02-13T15:00:00Z"), visit("2026-03-10T15:00:00Z"),
        ];

        const { buckets, totals } = await trends();

        expect(buckets.map(sides)).toEqual([
            { uniqueParticipants: 1, uniqueNotEnrolled: 1, totalParticipantHours: 2, totalNotEnrolledHours: 1 },
            NOT_ENROLLED,
        ]);
        expect(sides(totals)).toEqual({ uniqueParticipants: 1, uniqueNotEnrolled: 1, totalParticipantHours: 2, totalNotEnrolledHours: 2 });
    });
});

describe("GET /api/facility/trends — range", () => {
    pinTimezone();

    // New York midnight is 05:00Z in winter and 04:00Z in summer. The second instant is
    // still Dec 31, 2025 in New York.
    it.each([
        ["2026-03-20T16:00:00Z", "week", "2025-12-14T05:00:00.000Z", "2026-03-15T04:00:00.000Z"],
        ["2026-03-20T16:00:00Z", "month", "2025-03-01T05:00:00.000Z", "2026-03-01T05:00:00.000Z"],
        ["2026-03-20T16:00:00Z", "quarter", "2024-01-01T05:00:00.000Z", "2026-01-01T05:00:00.000Z"],
        ["2026-03-20T16:00:00Z", "year", "2021-01-01T05:00:00.000Z", "2026-01-01T05:00:00.000Z"],
        ["2026-01-01T04:30:00Z", "week", "2025-09-28T04:00:00.000Z", "2025-12-28T05:00:00.000Z"],
        ["2026-01-01T04:30:00Z", "month", "2024-12-01T05:00:00.000Z", "2025-12-01T05:00:00.000Z"],
        ["2026-01-01T04:30:00Z", "quarter", "2023-10-01T04:00:00.000Z", "2025-10-01T04:00:00.000Z"],
        ["2026-01-01T04:30:00Z", "year", "2020-01-01T05:00:00.000Z", "2025-01-01T05:00:00.000Z"],
    ])("at %s the %s view runs from %s to the period starting %s", async (now, period, oldest, current) => {
        setNow(now);
        const justBefore = new Date(Date.parse(oldest) - 1).toISOString();
        storedVisits = [visit(justBefore), visit(oldest), visit(current)];

        const { buckets, totals } = await trends(`period=${period}`);

        expect(buckets.map((b) => b.periodStart)).toEqual([oldest, current]);
        expect(totals.totalNotEnrolledHours).toBe(2);
    });
});
