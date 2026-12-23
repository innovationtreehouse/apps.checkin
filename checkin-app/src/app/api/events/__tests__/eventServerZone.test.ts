/**
 * @jest-environment ./test/tzNodeEnvironment.mjs
 *
 * POST /api/events stores the same instants whatever zone the server runs in. Lord Howe
 * skips 02:00 to 02:30 on 2026-10-04; the org zone, Chicago, does not.
 */
import { getServerSession } from "next-auth/next";
import { POST } from "@/app/api/events/route";
import { pinTimezone } from "@/test-helpers/tz";

const mockCreateMany = jest.fn();

jest.mock("@/lib/prisma", () => {
    const db = {
        event: { createMany: (args: unknown) => mockCreateMany(args) },
        person: { findFirst: jest.fn(async () => ({ householdId: 9 })) },
        auditLog: { create: jest.fn() },
        $transaction: (fn: (tx: unknown) => unknown) => fn(db),
    };
    return { __esModule: true, default: db };
});
jest.mock("@/lib/appSettings", () => ({
    ...jest.requireActual("@/lib/appSettings"),
    getAppSettings: jest.fn(async () => ({ timezone: "America/Chicago" })),
}));

async function storedTimes(body: Record<string, unknown>): Promise<string[][]> {
    const res = await POST(
        new Request("http://localhost/api/events", { method: "POST", body: JSON.stringify({ name: "Session", ...body }) }) as never,
    );
    expect(res.status).toBe(200);
    const { data } = mockCreateMany.mock.calls[0][0] as { data: { startAt: Date; endAt: Date }[] };
    return data.map(({ startAt, endAt }) => [startAt.toISOString(), endAt.toISOString()]);
}

beforeEach(() => {
    jest.clearAllMocks();
    mockCreateMany.mockResolvedValue({ count: 1 });
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 1, householdId: 9, isSysadmin: true, isBoardMember: true, isKeyholder: false } });
});

describe.each(["UTC", "Australia/Lord_Howe"])("POST /api/events with the server in %s", (serverZone) => {
    pinTimezone(serverZone);

    it("stores a single session at the org's wall clock", async () => {
        expect(await storedTimes({ startDate: "2026-10-04", startTime: "02:15", endTime: "03:15" }))
            .toEqual([["2026-10-04T07:15:00.000Z", "2026-10-04T08:15:00.000Z"]]);
    });

    it("stores a weekly series at the org's wall clock", async () => {
        expect(await storedTimes({
            startDate: "2026-09-27", startTime: "02:15", endTime: "03:15",
            recurrence: { daysOfWeek: [0], until: "2026-10-04" },
        })).toEqual([
            ["2026-09-27T07:15:00.000Z", "2026-09-27T08:15:00.000Z"],
            ["2026-10-04T07:15:00.000Z", "2026-10-04T08:15:00.000Z"],
        ]);
    });

    it("keeps the wall clock across the org's clock change and past UTC midnight", async () => {
        expect(await storedTimes({
            startDate: "2026-10-25", startTime: "18:30", endTime: "20:00",
            recurrence: { daysOfWeek: [0], until: "2026-11-01" },
        })).toEqual([
            ["2026-10-25T23:30:00.000Z", "2026-10-26T01:00:00.000Z"],
            ["2026-11-02T00:30:00.000Z", "2026-11-02T02:00:00.000Z"],
        ]);
    });
});
