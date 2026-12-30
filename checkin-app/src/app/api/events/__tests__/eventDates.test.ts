/**
 * @jest-environment node
 *
 * The event create and reschedule routes refuse a date the calendar lacks with a 400.
 */
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { POST } from "@/app/api/events/route";
import { PATCH } from "@/app/api/events/[id]/route";

const mockCreateMany = jest.fn(async () => ({ count: 1 }));

jest.mock("@/lib/prisma", () => {
    const db = {
        event: { findUnique: jest.fn(), update: jest.fn(), createMany: () => mockCreateMany() },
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

const post = (startDate: string) => POST(
    new Request("http://localhost/api/events", { method: "POST", body: JSON.stringify({ name: "Session", startDate, startTime: "15:00", endTime: "17:00" }) }) as never,
);
const patch = (startAt?: string, endAt?: string) => PATCH(
    new Request("http://localhost/api/events/200", { method: "PATCH", body: JSON.stringify({ action: "editTime", startAt, endAt }) }) as never,
    { params: Promise.resolve({ id: "200" }) },
);

beforeEach(() => {
    jest.clearAllMocks();
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 1, householdId: 9, isSysadmin: true, isBoardMember: true, isKeyholder: false } });
    (prisma.event.findUnique as jest.Mock).mockResolvedValue({
        id: 200, programId: null, name: "Session", recurringGroupId: null,
        startAt: new Date("2099-01-01T10:00:00Z"), endAt: new Date("2099-01-01T12:00:00Z"), program: null,
    });
    (prisma.event.update as jest.Mock).mockResolvedValue({ id: 200 });
});

describe("POST /api/events", () => {
    it("refuses an impossible date, creating nothing", async () => {
        expect((await post("2099-02-31")).status).toBe(400);
        expect(mockCreateMany).not.toHaveBeenCalled();
    });

    it("refuses a series whose weekday never falls in its range, creating nothing", async () => {
        // 2099-02-27 is a Friday; the series asks for Mondays and stops the next day.
        const res = await POST(new Request("http://localhost/api/events", {
            method: "POST",
            body: JSON.stringify({ name: "Session", startDate: "2099-02-27", startTime: "15:00", endTime: "17:00", recurrence: { daysOfWeek: [1], until: "2099-02-28" } }),
        }) as never);
        expect(res.status).toBe(400);
        expect(mockCreateMany).not.toHaveBeenCalled();
    });

    it("creates on a valid date", async () => {
        expect((await post("2099-02-27")).status).toBe(200);
        expect(mockCreateMany).toHaveBeenCalled();
    });
});

describe("PATCH /api/events/[id]", () => {
    it.each(["2099-02-31T15:00:00.000Z", "not a date"])("refuses %s, writing nothing", async (startAt) => {
        expect((await patch(startAt)).status).toBe(400);
        expect(prisma.event.update).not.toHaveBeenCalled();
    });

    it.each([
        ["an end before the start", "2099-02-27T15:00:00.000Z", "2099-02-27T14:00:00.000Z"],
        ["an end equal to the start", "2099-02-27T15:00:00.000Z", "2099-02-27T15:00:00.000Z"],
        ["a new start past the current end", "2099-02-27T15:00:00.000Z", undefined],
        ["a new end before the current start", undefined, "2098-12-31T12:00:00.000Z"],
    ])("refuses %s, writing nothing", async (_label, startAt, endAt) => {
        expect((await patch(startAt, endAt)).status).toBe(400);
        expect(prisma.event.update).not.toHaveBeenCalled();
    });

    it("saves a valid date-time", async () => {
        expect((await patch("2099-02-27T15:00:00.000Z", "2099-02-27T17:00:00.000Z")).status).toBe(200);
        expect((prisma.event.update as jest.Mock).mock.calls[0][0].data.startAt).toEqual(new Date("2099-02-27T15:00:00.000Z"));
    });
});
