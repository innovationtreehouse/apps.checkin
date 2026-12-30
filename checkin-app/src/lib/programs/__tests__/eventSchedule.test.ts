/** @jest-environment node */
import { expandRecurrence, type RecurrenceErrors, type RecurrenceInput } from "@/lib/programs/rules/eventSchedule";
import { formatDateOnly, isoDay, parseDay } from "@/lib/time";

const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];

/** The days as yyyy-mm-dd, or the reasons it was refused. */
function expand(startDate: string, until: RecurrenceInput["until"], daysOfWeek: RecurrenceInput["daysOfWeek"]): string[] | RecurrenceErrors {
    const series = expandRecurrence({ startDate, until, daysOfWeek });
    return series.ok ? series.days.map(isoDay) : series.errors;
}
const overLimit = (lastAllowed: string) =>
    `A recurring series can cover at most 365 days. With this start date, the last end date allowed is ${formatDateOnly(parseDay(lastAllowed))}.`;

describe("expandRecurrence", () => {
    it("gives every matching day, both ends included", () => {
        // 2026-10-05 is a Monday.
        expect(expand("2026-10-05", "2026-10-14", [1, 3])).toEqual(["2026-10-05", "2026-10-07", "2026-10-12", "2026-10-14"]);
        expect(expand("2026-10-05", "2026-10-05", [1])).toEqual(["2026-10-05"]);
    });

    it.each([
        ["an ordinary year", "2027-01-04", "2028-01-03"],
        ["a leap day", "2028-01-01", "2028-12-30"],
    ])("gives all 365 days of the longest range, over %s", (_label, start, until) => {
        const days = expand(start, until, EVERY_DAY);
        expect(days).toHaveLength(365);
        expect(days).toEqual(expect.arrayContaining([start, until]));
    });

    it("includes the leap day", () => {
        expect(expand("2028-02-28", "2028-03-01", EVERY_DAY)).toEqual(["2028-02-28", "2028-02-29", "2028-03-01"]);
    });

    it.each<[string, string, RecurrenceInput["until"], RecurrenceInput["daysOfWeek"], RecurrenceErrors]>([
        ["366 days", "2027-01-04", "2028-01-04", [1], { until: overLimit("2028-01-03") }],
        ["366 days over a leap day", "2028-01-01", "2028-12-31", [1], { until: overLimit("2028-12-30") }],
        ["57 Mondays", "2027-01-04", "2028-01-31", [1], { until: overLimit("2028-01-03") }],
        ["no matching weekday", "2026-02-10", "2026-02-12", [0], { until: "The selected day(s) don't fall within the start–end date range. Pick a wider range or different days." }],
        ["an end before the start", "2026-02-10", "2026-02-09", [2], { until: "The end date must be on or after the start date." }],
        ["an empty weekday list", "2026-02-10", "2026-03-10", [], { days: "Pick at least one day of the week." }],
        ["missing weekdays", "2026-02-10", "2026-03-10", undefined, { days: "Pick at least one day of the week." }],
        ["a weekday that isn't one", "2026-02-10", "2026-03-10", [1, 7], { days: "Days of the week must be numbers from 0 (Sunday) to 6 (Saturday)." }],
        ["an empty end date", "2026-02-10", "", [2], { until: "Pick an end date for recurring events." }],
        ["a missing end date", "2026-02-10", undefined, [2], { until: "Pick an end date for recurring events." }],
        ["no weekday and no end date", "2026-02-10", null, null, { days: "Pick at least one day of the week.", until: "Pick an end date for recurring events." }],
        ["an end date that isn't real", "2026-02-10", "2026-02-31", [2], { until: "The end date isn't a valid date." }],
        ["a start date that isn't real", "2026-02-31", "2026-03-31", [2], { start: "The start date isn't a valid date." }],
    ])("refuses %s", (_label, start, until, daysOfWeek, errors) => {
        expect(expand(start, until, daysOfWeek)).toEqual(errors);
    });
});
