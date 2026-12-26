/**
 * @jest-environment node
 *
 * GET /api/facility/corrections reads `from` and `to` as real calendar days or timestamps.
 */
import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { GET } from "../route";

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/verify-kiosk", () => ({
    getKioskPublicKeys: jest.fn(() => []),
    verifyKioskSignature: jest.fn(() => ({ ok: false })),
}));
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        auditLog: { findMany: jest.fn() },
        appSettings: { findUnique: jest.fn() },
    },
}));

const findMany = prisma.auditLog.findMany as unknown as jest.Mock;

const get = (query: string) =>
    GET(new Request(`http://localhost/api/facility/corrections?${query}`) as unknown as NextRequest, { params: Promise.resolve({}) });

beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(getServerSession).mockResolvedValue({ user: { id: 1, isBoardMember: true } });
    findMany.mockResolvedValue([]);
    (prisma.appSettings.findUnique as unknown as jest.Mock).mockResolvedValue({ timezone: "America/Chicago", locale: "en-US" });
});

it.each([
    ["from", "from=2026-02-31T10:00:00Z&to=2026-04-01", "Invalid from date."],
    ["to", "from=2026-02-01&to=2026-02-31T10:00:00Z", "Invalid to date."],
])("refuses a %s on a day the calendar lacks with a 400 and reads nothing", async (_param, query, error) => {
    const res = await get(query);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error });
    expect(findMany).not.toHaveBeenCalled();
});

it("filters by the timestamps sent", async () => {
    expect((await get("from=2026-02-28T10:00:00Z&to=2026-03-03T10:00:00Z")).status).toBe(200);
    expect(findMany.mock.calls[0][0].where.timestamp).toEqual({
        gte: new Date("2026-02-28T10:00:00Z"),
        lte: new Date("2026-03-03T10:00:00Z"),
    });
});
