import { calendarDayIn, dayStartIn } from "@/lib/time";

// Shared by facility/trends, its page and facility/corrections, so all of them
// bucket on the same org-timezone logic.
export type PeriodType = "week" | "month" | "quarter" | "year";

// Period boundaries are the org's wall clock, not the server's: the day is taken in
// the org zone, moved on UTC fields, and converted to an instant once.
/** Start of the period containing `date`, or of the one `periodsBack` before it. */
export function getPeriodStart(date: Date, period: PeriodType, timeZone: string, periodsBack = 0): Date {
    const d = calendarDayIn(date, timeZone);
    if (period === "week") {
        d.setUTCDate(d.getUTCDate() - d.getUTCDay() - 7 * periodsBack);
    } else if (period === "month") {
        d.setUTCMonth(d.getUTCMonth() - periodsBack, 1);
    } else if (period === "quarter") {
        d.setUTCMonth((Math.floor(d.getUTCMonth() / 3) - periodsBack) * 3, 1);
    } else {
        d.setUTCFullYear(d.getUTCFullYear() - periodsBack, 0, 1);
    }
    return dayStartIn(d, timeZone);
}
