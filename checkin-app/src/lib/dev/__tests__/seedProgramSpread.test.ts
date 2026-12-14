import { nextYearProgramOffset } from "@/lib/dev/seed-helpers";
import { membershipYearOf } from "@/lib/programYear";

const DAY_MS = 24 * 60 * 60 * 1000;
const boundary = new Date("2020-09-01T00:00:00.000Z");

describe("nextYearProgramOffset", () => {
    it.each([
        ["the boundary day", "2026-09-01"],
        ["the day before the boundary", "2026-08-31"],
        ["the day after the boundary", "2026-09-02"],
        ["mid-year", "2027-01-15"],
    ])("on %s, starts the program in the next membership year", (_label, todayIso) => {
        const today = new Date(`${todayIso}T00:00:00.000Z`);
        const startAt = new Date(today.getTime() + nextYearProgramOffset(boundary, today) * DAY_MS);
        expect(membershipYearOf(boundary, startAt)).toBe(membershipYearOf(boundary, today) + 1);
    });

    it("lands two weeks past the boundary on the boundary day", () => {
        const today = new Date("2026-09-01T00:00:00.000Z");
        expect(nextYearProgramOffset(boundary, today)).toBe(365 + 14);
    });
});
