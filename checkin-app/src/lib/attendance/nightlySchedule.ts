import { fromZonedTime } from "date-fns-tz";
import { config } from "@/lib/config";
import { logger } from "@/lib/logger";
import { calendarDayIn } from "@/lib/time";

/** The nightly close's local time of day, in its schedule's zone. */
export type DailyClose = { hour: number; minute: number; timeZone: string };

const DAY_MS = 24 * 60 * 60 * 1000;
const WILDCARD = new Set(["*", "?"]);

function fieldIn(value: string, max: number): number | null {
    if (!/^\d{1,2}$/.test(value)) return null;
    const n = Number(value);
    return n <= max ? n : null;
}

/** Whether `timeZone` names an IANA zone this runtime knows. */
export function isTimeZone(timeZone: string): boolean {
    try {
        new Intl.DateTimeFormat("en-US", { timeZone });
        return true;
    } catch {
        return false;
    }
}

function readEntry(raw: string): DailyClose | string {
    let entries: unknown;
    try {
        entries = JSON.parse(raw);
    } catch {
        return "is not JSON";
    }
    if (!Array.isArray(entries)) return "is not a list";
    const entry = entries.find((e: unknown): e is object => typeof e === "object" && e !== null && "job" in e && e.job === "nightly");
    if (!entry) return "has no nightly entry";
    const schedule = "schedule" in entry ? entry.schedule : undefined;
    const timezone = "timezone" in entry ? entry.timezone : undefined;
    // AWS Scheduler cron: minutes hours day-of-month month day-of-week year.
    const fields = typeof schedule === "string" ? /^cron\((.*)\)$/.exec(schedule.trim())?.[1].trim().split(/\s+/) : undefined;
    if (!fields || fields.length !== 6) return "nightly schedule is not a six-field cron()";
    const [minuteField, hourField, ...rest] = fields;
    const minute = fieldIn(minuteField, 59);
    const hour = fieldIn(hourField, 23);
    if (minute === null || hour === null || !rest.every(f => WILDCARD.has(f))) {
        return "nightly schedule is not one fixed time every day";
    }
    // AWS Scheduler reads a schedule with no zone as UTC.
    const timeZone = timezone === undefined ? "UTC" : timezone;
    if (typeof timeZone !== "string" || !isTimeZone(timeZone)) return "nightly timezone is not an IANA zone";
    return { hour, minute, timeZone };
}

/** The nightly entry of a `CRON_SCHEDULES` value, or null (logged) when it is absent or unsupported. */
export function parseNightlySchedule(raw: string | null): DailyClose | null {
    if (!raw) {
        logger.info("CRON_SCHEDULES is unset: the nightly close departs open visits at its run time.");
        return null;
    }
    const parsed = readEntry(raw);
    if (typeof parsed === "string") {
        logger.warn(`CRON_SCHEDULES ${parsed}: the nightly close departs open visits at its run time.`);
        return null;
    }
    return parsed;
}

let cached: { value: DailyClose | null } | null = null;

/** The nightly close's schedule from config, read and logged once per process. */
export function nightlySchedule(): DailyClose | null {
    cached ??= { value: parseNightlySchedule(config.cronSchedules()) };
    return cached.value;
}

/** The first scheduled nightly close strictly after `arrivedAt`, in the schedule's zone. */
export function firstScheduledCloseAfter(arrivedAt: Date, close: DailyClose): Date {
    const localDay = calendarDayIn(arrivedAt, close.timeZone);
    const hhmm = `${String(close.hour).padStart(2, "0")}:${String(close.minute).padStart(2, "0")}:00`;
    const closeOn = (day: Date) => fromZonedTime(`${day.toISOString().slice(0, 10)}T${hhmm}`, close.timeZone);
    const sameDay = closeOn(localDay);
    return sameDay > arrivedAt ? sameDay : closeOn(new Date(localDay.getTime() + DAY_MS));
}
