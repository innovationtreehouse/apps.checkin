/** @jest-environment node */
import * as fc from "fast-check";
import { expandRecurrence, MAX_SERIES_DAYS } from "@/lib/programs/rules/eventSchedule";
import { addDays, calendarDay, isoDay, type CalendarDay } from "@/lib/time";

// The fixed seed gives every run the same inputs.
const RUNS = { seed: 20261231, numRuns: 500 };

/** `lengthDays` counts both ends, so 1 ends on the start day and 0 ends the day before it. */
type SeriesRequest = { start: CalendarDay; lengthDays: number; daysOfWeek: number[] };

const request: fc.Arbitrary<SeriesRequest> = fc.record({
    // Three years of start days, with 2028's leap day in the middle one.
    start: fc.integer({ min: 0, max: 1095 }).map((n) => addDays(calendarDay(2027, 0, 1), n)),
    lengthDays: fc.oneof(
        fc.integer({ min: 1, max: 7 }),
        fc.integer({ min: -60, max: MAX_SERIES_DAYS + 35 }),
        fc.integer({ min: MAX_SERIES_DAYS - 1, max: MAX_SERIES_DAYS + 2 }),
    ),
    daysOfWeek: fc.array(
        fc.oneof(
            { weight: 20, arbitrary: fc.integer({ min: 0, max: 6 }) },
            { weight: 1, arbitrary: fc.constantFrom(-1, 7, 1.5) },
        ),
        { maxLength: 7 },
    ),
});

const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
const examples: [SeriesRequest][] = [
    [{ start: calendarDay(2028, 0, 1), lengthDays: MAX_SERIES_DAYS, daysOfWeek: EVERY_DAY }],
    [{ start: calendarDay(2028, 0, 1), lengthDays: MAX_SERIES_DAYS + 1, daysOfWeek: EVERY_DAY }],
    [{ start: calendarDay(2028, 1, 28), lengthDays: 3, daysOfWeek: EVERY_DAY }],
    [{ start: calendarDay(2027, 11, 31), lengthDays: 2, daysOfWeek: EVERY_DAY }],
];

const endOf = ({ start, lengthDays }: SeriesRequest) => addDays(start, lengthDays - 1);
const expand = (r: SeriesRequest) => expandRecurrence({ startDate: isoDay(r.start), until: isoDay(endOf(r)), daysOfWeek: r.daysOfWeek });

const mustBeRefused = ({ lengthDays, daysOfWeek }: SeriesRequest) =>
    lengthDays < 1 || lengthDays > MAX_SERIES_DAYS || daysOfWeek.length === 0 || daysOfWeek.some((d) => !EVERY_DAY.includes(d));

const check = (rule: (r: SeriesRequest) => void) => fc.assert(fc.property(request, rule), { ...RUNS, examples });

/** Checks a rule on the days of every series that is returned. */
const checkSeries = (rule: (days: CalendarDay[], r: SeriesRequest) => void) =>
    check((r) => {
        const series = expand(r);
        if (series.ok) rule(series.days, r);
    });

describe("expandRecurrence, for any start day, end day and weekdays", () => {
    it("returns only days from the start day to the end day", async () => {
        await checkSeries((days, r) => {
            expect(days.filter((day) => day < r.start || day > endOf(r))).toEqual([]);
        });
    });

    it("returns only days on a chosen weekday", async () => {
        await checkSeries((days, r) => {
            expect(days.filter((day) => !r.daysOfWeek.includes(day.getUTCDay()))).toEqual([]);
        });
    });

    it("returns days in ascending order, none twice", async () => {
        await checkSeries((days) => {
            expect(days.filter((day, i) => i > 0 && day <= days[i - 1])).toEqual([]);
        });
    });

    it("leaves out no day on a chosen weekday", async () => {
        await check((r) => {
            if (mustBeRefused(r)) return;
            const series = expand(r);
            const returned = new Set(series.ok ? series.days.map(isoDay) : []);
            const chosen = Array.from({ length: r.lengthDays }, (_, i) => addDays(r.start, i)).filter((day) => r.daysOfWeek.includes(day.getUTCDay()));
            expect(chosen.map(isoDay).filter((day) => !returned.has(day))).toEqual([]);
        });
    });

    it("returns a series of at least one day that spans no more than the limit", async () => {
        await checkSeries((days) => {
            expect(days.length).toBeGreaterThan(0);
            expect(days[days.length - 1] <= addDays(days[0], MAX_SERIES_DAYS - 1)).toBe(true);
        });
    });

    it("refuses a range that is too long or ends before it starts, and missing or invalid weekdays, with a reason", async () => {
        await check((r) => {
            if (!mustBeRefused(r)) return;
            const series = expand(r);
            expect(series.ok).toBe(false);
            expect(series.ok ? [] : Object.values(series.errors).filter(Boolean)).not.toEqual([]);
        });
    });

    it("is tried on inputs that reach a series and every refusal", async () => {
        const reached = (await fc.sample(request, RUNS)).flatMap((r) => {
            const series = expand(r);
            // The over-limit reason goes on to name a date that differs by start day.
            if (!series.ok) return Object.values(series.errors).flatMap((reason) => (reason ? [reason.replace(/ With this start date.*/, "")] : []));

            const labels = ["a series"];
            const leapDay = calendarDay(2028, 1, 29);
            if (r.start <= leapDay && leapDay <= endOf(r)) labels.push("a series over a leap day");
            if (r.start.getUTCFullYear() < endOf(r).getUTCFullYear()) labels.push("a series over a year end");
            if (r.lengthDays === MAX_SERIES_DAYS) labels.push("a series of the longest range");
            return labels;
        });
        expect(new Set(reached)).toEqual(new Set([
            "a series",
            "a series over a leap day",
            "a series over a year end",
            "a series of the longest range",
            "Pick at least one day of the week.",
            "Days of the week must be numbers from 0 (Sunday) to 6 (Saturday).",
            "The end date must be on or after the start date.",
            `A recurring series can cover at most ${MAX_SERIES_DAYS} days.`,
            "The selected day(s) don't fall within the start–end date range. Pick a wider range or different days.",
        ]));
    });
});
