/**
 * @jest-environment ./test/tzNodeEnvironment.mjs
 *
 * A chosen date covers seven whole days each side, inclusive, as days in the
 * organisation's zone. With no date, each route loads the days its page names.
 *
 * Runs with the process in UTC, as the server does, and the organisation in
 * America/Chicago; the assertions are exact UTC instants.
 */

import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { pinTimezone } from "@/test-helpers/tz";
import { GET as profileVisitsGET } from "@/app/api/profile/visits/route";
import { GET as householdVisitsGET } from "@/app/api/household/visits/route";

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/verify-kiosk", () => ({
    getKioskPublicKeys: jest.fn(() => []),
    verifyKioskSignature: jest.fn(() => ({ ok: false })),
}));
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        person: { findUnique: jest.fn() },
        visit: { findMany: jest.fn() },
        appSettings: { upsert: jest.fn() },
    },
}));

const mockSession = getServerSession as jest.Mock;
const mockFindMany = prisma.visit.findMany as unknown as jest.Mock;
const mockSettings = prisma.appSettings.upsert as unknown as jest.Mock;
const mockPersonFindUnique = prisma.person.findUnique as unknown as jest.Mock;

beforeEach(() => {
    jest.clearAllMocks();
    mockSession.mockResolvedValue({ user: { id: 1 } });
    mockFindMany.mockResolvedValue([]);
    mockSettings.mockResolvedValue({ timezone: "America/Chicago", locale: "en-US" });
    mockPersonFindUnique.mockResolvedValue({ householdId: 7 });
});

type Route = (req: Request) => Promise<Response>;
const profile = profileVisitsGET as unknown as Route;
const household = householdVisitsGET as unknown as Route;

async function windowFor(route: Route, query = ""): Promise<Record<string, string>> {
    await route(new Request(`http://localhost/api/visits${query}`));
    expect(mockFindMany).toHaveBeenCalledTimes(1);
    const { arrivedAt } = mockFindMany.mock.calls[0][0].where as { arrivedAt: Record<string, Date> };
    return Object.fromEntries(Object.entries(arrivedAt).map(([bound, at]) => [bound, at.toISOString()]));
}

describe("visit windows", () => {
    pinTimezone("UTC");

    beforeEach(() => {
        jest.useFakeTimers({ now: new Date("2026-12-22T18:00:00.000Z"), doNotFake: ["nextTick", "setImmediate"] });
    });
    afterEach(() => { jest.useRealTimers(); });

    describe.each([
        ["GET /api/profile/visits", profile],
        ["GET /api/household/visits", household],
    ])("%s for a chosen date", (_name, route) => {
        it("covers 8 to 22 December in full for 15 December", async () => {
            expect(await windowFor(route, "?date=2026-12-15")).toEqual({
                gte: "2026-12-08T06:00:00.000Z",
                lt: "2026-12-23T06:00:00.000Z",
            });
        });

        it("starts and ends at local midnight across the start of daylight saving", async () => {
            expect(await windowFor(route, "?date=2026-03-04")).toEqual({
                gte: "2026-02-25T06:00:00.000Z",
                lt: "2026-03-12T05:00:00.000Z",
            });
        });

        it("starts and ends at local midnight across the end of daylight saving", async () => {
            expect(await windowFor(route, "?date=2026-11-01")).toEqual({
                gte: "2026-10-25T05:00:00.000Z",
                lt: "2026-11-09T06:00:00.000Z",
            });
        });

        it.each(["not-a-date", "2026-02-31", "2026-12-15T12:00:00.000Z"])("refuses %s with a 400 and reads no visits", async (date) => {
            const res = await route(new Request(`http://localhost/api/visits?date=${date}`));
            expect(res.status).toBe(400);
            expect(await res.json()).toEqual({ error: "Invalid date" });
            expect(mockFindMany).not.toHaveBeenCalled();
        });
    });

    it("loads the last two weeks on My Visits when no date is chosen", async () => {
        expect(await windowFor(profile)).toEqual({
            gte: "2026-12-08T06:00:00.000Z",
            lte: "2026-12-22T18:00:00.000Z",
        });
    });

    it("loads the past 7 days on the household page when no date is chosen", async () => {
        expect(await windowFor(household)).toEqual({
            gte: "2026-12-15T06:00:00.000Z",
            lte: "2026-12-22T18:00:00.000Z",
        });
    });
});
