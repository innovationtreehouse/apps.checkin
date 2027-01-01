/** @jest-environment node */
import type { DbClient } from "@/lib/db-client";
import { bgStatus } from "@/lib/membership/bgStatus";
import { checkStanding } from "@/lib/membership/checkRejections";
import { lacksCurrentCheck } from "@/lib/membership/positionCheck";
import { bgFreshThreshold, bgThresholdForYear, bgValidUntilBoundary } from "@/lib/membership/renewal";
import { membershipYearOf, membershipYearStart } from "@/lib/programYear";
import { isSupervisingAdult } from "@/lib/supervision";

const DAY = 86_400_000;

type Settings = { orgMembershipYearBoundary: Date | null; bgRecheckMonths: number };

const countsAtCheckIn = (check: Date | null, settings: Settings, today: Date) => isSupervisingAdult({
    householdId: 1, dateOfBirth: null, isDeclaredAdult: true, ageToCome: null, lastBackgroundCheck: check,
    household: { orgMembership: { status: "ACTIVE" } },
}, settings, today, () => false);

const countsForMembership = (check: Date | null, { orgMembershipYearBoundary: boundary, bgRecheckMonths }: Settings, today: Date) =>
    checkStanding(check, [], bgThresholdForYear(boundary, bgRecheckMonths, boundary && membershipYearOf(boundary, today))) === "CLEARED";

const passesPositionGate = async (check: Date, settings: Settings, today: Date) => {
    const person = { dateOfBirth: null, isDeclaredAdult: true, ageToCome: null, lastBackgroundCheck: check };
    const db = { boardSettings: { findUnique: async () => settings }, person: { findUnique: async () => person } } as unknown as DbClient;
    return !(await lacksCurrentCheck(db, 1, today));
};

describe("the days a background check counts", () => {
    const settings = { orgMembershipYearBoundary: new Date("2000-09-01"), bgRecheckMonths: 12 };

    it("a check dated on the cutoff day counts for the whole year that boundary opens", () => {
        const check = new Date("2025-09-01T14:32:00Z");
        for (const today of ["2026-08-31", "2026-09-01", "2026-09-02", "2027-08-31"]) {
            expect([today, countsAtCheckIn(check, settings, new Date(today))]).toEqual([today, true]);
            expect(countsForMembership(check, settings, new Date(today))).toBe(true);
        }
        expect(countsAtCheckIn(check, settings, new Date("2027-09-01"))).toBe(false);
    });

    it("a check dated the day before the cutoff stops counting on the boundary day", () => {
        const check = new Date("2025-08-31");
        expect(countsAtCheckIn(check, settings, new Date("2026-08-31"))).toBe(true);
        expect(countsAtCheckIn(check, settings, new Date("2026-09-01"))).toBe(false);
        expect(countsForMembership(check, settings, new Date("2026-09-01"))).toBe(false);
    });

    it.each([
        // The renewal window opens on July 1, two months before the boundary.
        ["2025-08-31", "2026-06-30", true, true],
        ["2025-08-31", "2026-07-01", true, false],
        ["2025-08-31", "2026-08-31", true, false],
        ["2025-08-31", "2026-09-01", false, false],
        ["2025-09-01", "2026-07-01", true, true],
        ["2025-09-01", "2026-09-01", true, true],
        ["2025-09-01", "2027-06-30", true, true],
    ])("check-in reads the year in progress and the position gate the live year: a check dated %s on %s", async (check, today, checkIn, gate) => {
        expect(countsAtCheckIn(new Date(check), settings, new Date(today))).toBe(checkIn);
        expect(await passesPositionGate(new Date(check), settings, new Date(today))).toBe(gate);
    });

    it.each([1, 6, 12, 24, 27, 29, 36])("are the same at check-in, for membership and up to the shown date, at %i months", (months) => {
        const mismatches: string[] = [];
        for (let b = Date.UTC(2026, 0, 1); b < Date.UTC(2029, 0, 1); b += DAY) {
            const boundary = new Date(b);
            const settings = { orgMembershipYearBoundary: boundary, bgRecheckMonths: months };
            const cutoff = bgFreshThreshold(boundary, months)!.getTime();
            const nextYear = membershipYearStart(boundary, boundary.getUTCFullYear() + 1).getTime();
            for (let offset = -4; offset <= 4; offset++) {
                const check = new Date(cutoff + offset * DAY);
                const validUntil = bgValidUntilBoundary(check, settings)!.getTime();
                for (const day of [b - DAY, b, b + DAY, nextYear - DAY]) {
                    const today = new Date(day);
                    const expected = countsForMembership(check, settings, today);
                    const agrees = countsAtCheckIn(check, settings, today) === expected
                        && validUntil > day === expected
                        && (bgStatus(check, settings, today) !== "EXPIRED") === expected;
                    const wholeYear = day < b || expected === (offset >= 0);
                    if (!agrees || !wholeYear) mismatches.push(`check ${check.toISOString().slice(0, 10)}, boundary ${boundary.toISOString().slice(0, 10)}, on ${today.toISOString().slice(0, 10)}`);
                }
            }
        }
        expect(mismatches.slice(0, 5)).toEqual([]);
    });

    it.each([
        ["the recheck period is unset", new Date("2026-01-01"), { ...settings, bgRecheckMonths: 0 }],
        ["the boundary is unset", new Date("2026-01-01"), { ...settings, orgMembershipYearBoundary: null }],
        ["no check is on file", null, settings],
    ])("are none when %s", (_, check, s) => {
        const today = new Date("2026-03-01");
        expect(countsAtCheckIn(check, s, today)).toBe(false);
        expect(countsForMembership(check, s, today)).toBe(false);
        expect(bgValidUntilBoundary(check, s)).toBeNull();
    });
});
