import { addDays, formatDateOnly, parseDay, type CalendarDay } from "@/lib/time";

/** The most days a repeating series can span, counting its first day. */
export const MAX_SERIES_DAYS = 365;

/** Why a series is refused, by the field each reason belongs to. */
export type RecurrenceErrors = { start?: string; days?: string; until?: string };

/** What the caller was sent, so the end date and weekdays may be missing. */
export type RecurrenceInput = {
    /** The first day, as yyyy-mm-dd. */
    startDate: string;
    /** The last day, as yyyy-mm-dd, itself included. */
    until: string | null | undefined;
    /** Weekday numbers; 0 is Sunday. */
    daysOfWeek: readonly number[] | null | undefined;
};

function daysError(daysOfWeek: RecurrenceInput["daysOfWeek"]): string | undefined {
    if (!daysOfWeek?.length) return "Pick at least one day of the week.";
    if (!daysOfWeek.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) return "Days of the week must be numbers from 0 (Sunday) to 6 (Saturday).";
}

function untilError(start: CalendarDay | null, until: string | null | undefined): string | undefined {
    if (!until) return "Pick an end date for recurring events.";
    const end = parseDay(until);
    if (!end) return "The end date isn't a valid date.";
    if (!start) return;
    if (end < start) return "The end date must be on or after the start date.";
    const lastAllowed = addDays(start, MAX_SERIES_DAYS - 1);
    if (end > lastAllowed) {
        return `A recurring series can cover at most ${MAX_SERIES_DAYS} days. With this start date, the last end date allowed is ${formatDateOnly(lastAllowed)}.`;
    }
}

/** Every day a repeating series falls on, or why it can't be created; a series is never shortened to fit. */
export function expandRecurrence({ startDate, until, daysOfWeek }: RecurrenceInput):
    { ok: true; days: CalendarDay[] } | { ok: false; errors: RecurrenceErrors } {
    const start = parseDay(startDate);
    const end = parseDay(until);
    const errors: RecurrenceErrors = {
        start: start ? undefined : "The start date isn't a valid date.",
        days: daysError(daysOfWeek),
        until: untilError(start, until),
    };
    if (!start || !end || !daysOfWeek || errors.days || errors.until) return { ok: false, errors };

    const days: CalendarDay[] = [];
    for (let day = start; day <= end; day = addDays(day, 1)) {
        if (daysOfWeek.includes(day.getUTCDay())) days.push(day);
    }
    if (days.length === 0) {
        return { ok: false, errors: { until: "The selected day(s) don't fall within the start–end date range. Pick a wider range or different days." } };
    }
    return { ok: true, days };
}
