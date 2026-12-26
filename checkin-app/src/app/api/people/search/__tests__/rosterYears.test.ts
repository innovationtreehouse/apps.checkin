/**
 * @jest-environment node
 *
 * GET /api/people/search?roster=years: the membership years the badge page offers.
 */
import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import { orgToday } from "@/lib/appSettings";
import { calendarDay } from "@/lib/time";
import { GET } from "../route";

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/appSettings", () => ({ ...jest.requireActual("@/lib/appSettings"), orgToday: jest.fn() }));

type Application = { status: string; appliesToYear: number };
let mockApplications: Application[] = [];
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        boardSettings: { findUnique: jest.fn(async () => ({ orgMembershipYearBoundary: new Date("2020-09-01") })) },
        orgMembershipProcess: {
            count: jest.fn(async ({ where }: { where: Application }) =>
                mockApplications.filter((a) => a.status === where.status && a.appliesToYear === where.appliesToYear).length),
        },
    },
}));

const rosterYears = async () => {
    const res = await GET(new Request("http://localhost/api/people/search?roster=years") as unknown as NextRequest);
    expect(res.status).toBe(200);
    return res.json();
};
const settled = (appliesToYear: number): Application => ({ status: "ACTIVE", appliesToYear });

beforeEach(() => {
    mockApplications = [];
    jest.mocked(orgToday).mockResolvedValue(calendarDay(2026, 10, 15));
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 9, isBoardMember: true } });
});

describe("GET /api/people/search?roster=years", () => {
    it("lists the years some household settled, newest first, and leaves out a year with only closed applications", async () => {
        mockApplications = [settled(2024), settled(2026), settled(2026), { status: "ARCHIVED", appliesToYear: 2025 }];
        expect(await rosterYears()).toEqual({ years: ["2026-2027", "2024-2025"], current: "2026-2027" });
    });

    it("offers the current year first though nobody has settled it", async () => {
        mockApplications = [settled(2025)];
        expect(await rosterYears()).toEqual({ years: ["2026-2027", "2025-2026"], current: "2026-2027" });
    });

    it("counts the coming year as current once its renewal window opens", async () => {
        jest.mocked(orgToday).mockResolvedValue(calendarDay(2026, 6, 15));
        mockApplications = [settled(2025)];
        expect(await rosterYears()).toEqual({ years: ["2026-2027", "2025-2026"], current: "2026-2027" });
    });

    it("looks back five years and no further", async () => {
        mockApplications = [settled(2021), settled(2020)];
        expect((await rosterYears()).years).toEqual(["2026-2027", "2021-2022"]);
    });
});
