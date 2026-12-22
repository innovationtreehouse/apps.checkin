import { calendarDayIn, dayStartIn } from "@/lib/time";

// Shared by facility/trends and facility/corrections, so both bucket on the same
// org-timezone logic. formatPeriodLabel/getHoursBetween/getLookbackMonths stay in
// trends — nothing else needs them.
export type PeriodType = "week" | "month" | "quarter" | "year";

// Period boundaries are the org's wall clock, not the server's: the day is taken in
// the org zone, moved on UTC fields, and converted to an instant once.
export function getPeriodStart(date: Date, period: PeriodType, timeZone: string): Date {
    const d = calendarDayIn(date, timeZone);
    if (period === "week") {
        d.setUTCDate(d.getUTCDate() - d.getUTCDay());
    } else if (period === "month") {
        d.setUTCDate(1);
    } else if (period === "quarter") {
        d.setUTCMonth(Math.floor(d.getUTCMonth() / 3) * 3, 1);
    } else {
        d.setUTCMonth(0, 1);
    }
    return dayStartIn(d, timeZone);
}
