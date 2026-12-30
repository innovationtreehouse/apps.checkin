import { bgStatus as bgStatusIn } from "@/lib/membership/bgStatus";
import { calendarDayIn } from "@/lib/time";

// Boundary 1 Sept, 12-month recheck interval.
const settings = { orgMembershipYearBoundary: new Date(Date.UTC(2000, 8, 1)), bgRecheckMonths: 12 };
const day = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d));
// Mid-year: the upcoming boundary is 1 Sept 2026, so a check counts there from 1 Sept 2025.
const MARCH = new Date(Date.UTC(2026, 2, 15, 18));

type Settings = Parameters<typeof bgStatusIn>[1];
/** bgStatus with today taken in Chicago, the zone these cases were written for. */
const bgStatus = (check: Date | null, s: Settings, now: Date) => bgStatusIn(check, s, calendarDayIn(now, "America/Chicago"));

describe("bgStatus", () => {
    it("is VALID from the upcoming boundary's threshold on", () => {
        expect(bgStatus(day(2025, 9, 1), settings, MARCH)).toBe("VALID");
        expect(bgStatus(day(2026, 1, 1), settings, MARCH)).toBe("VALID");
    });

    it("expires before the upcoming year just under the threshold", () => {
        expect(bgStatus(new Date(day(2025, 9, 1).getTime() - 1), settings, MARCH)).toBe("EXPIRES_BEFORE_NEXT_YEAR");
        expect(bgStatus(day(2024, 9, 1), settings, MARCH)).toBe("EXPIRES_BEFORE_NEXT_YEAR");
    });

    it("is EXPIRED once it no longer counts at the boundary just passed", () => {
        expect(bgStatus(day(2024, 8, 31), settings, MARCH)).toBe("EXPIRED");
        expect(bgStatus(day(2020, 1, 1), settings, MARCH)).toBe("EXPIRED");
    });

    it("still counts the day before the boundary it does not cover, and is EXPIRED on the boundary day", () => {
        const check = day(2024, 8, 15);
        expect(bgStatus(check, settings, new Date(Date.UTC(2025, 7, 31, 18)))).toBe("EXPIRES_BEFORE_NEXT_YEAR");
        expect(bgStatus(check, settings, new Date(Date.UTC(2025, 8, 1, 18)))).toBe("EXPIRED");
    });

    it("expires on the org zone's day, not Chicago's", () => {
        // Stops counting on 1 Sept 2025; 12:30 AM on 1 Sept in New York, 11:30 PM on 31 Aug in Chicago.
        const check = day(2024, 8, 15);
        const instant = new Date("2025-09-01T04:30:00Z");
        expect(bgStatusIn(check, settings, calendarDayIn(instant, "America/New_York"))).toBe("EXPIRED");
        expect(bgStatusIn(check, settings, calendarDayIn(instant, "America/Chicago"))).toBe("EXPIRES_BEFORE_NEXT_YEAR");
    });

    it("judges against the upcoming boundary on the org's day", () => {
        // 8 PM on 31 Aug in Chicago, already 1 Sept in UTC: the upcoming boundary is still 1 Sept 2026.
        const instant = new Date("2026-09-01T01:00:00Z");
        const check = day(2026, 1, 1);
        expect(bgStatusIn(check, settings, calendarDayIn(instant, "America/Chicago"))).toBe("VALID");
        expect(bgStatusIn(check, settings, calendarDayIn(instant, "UTC"))).not.toBe("VALID");
    });

    it("shows nothing with the interval or boundary unset, or no check on file", () => {
        expect(bgStatus(day(2026, 1, 1), { ...settings, bgRecheckMonths: 0 }, MARCH)).toBeNull();
        expect(bgStatus(day(2026, 1, 1), { ...settings, orgMembershipYearBoundary: null }, MARCH)).toBeNull();
        expect(bgStatus(null, settings, MARCH)).toBeNull();
    });
});
