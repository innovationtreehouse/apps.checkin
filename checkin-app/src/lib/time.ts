import { formatInTimeZone, fromZonedTime } from "date-fns-tz";

/**
 * Seed default and offline fallback only — NOT the display zone. The organisation's
 * display zone is the editable `AppSettings.timezone` (lib/appSettings.ts), which the
 * server resolves per request and passes to the formatters below.
 */
export const APP_TIMEZONE = 'America/Chicago';

/** An instant, in any of the shapes the formatters accept. */
export type DateInput = Date | string | number | null | undefined;

/**
 * Options for the instant formatters. `timeZone` is required so the organisation's
 * configured zone is always passed in rather than read from ambient state: client
 * components get it from `useOrgTime()`, server callers from `resolveDisplayTimezone()`.
 */
export type ZonedOptions = Intl.DateTimeFormatOptions & { timeZone: string };

/**
 * Returns a localized date string for an instant, in the given timezone
 */
export function formatDate(date: DateInput, options: ZonedOptions): string {
    if (!date) return '';
    return new Date(date).toLocaleDateString(undefined, options);
}

/**
 * Returns a localized time string in the given timezone
 */
export function formatTime(date: DateInput, options: ZonedOptions): string {
    if (!date) return '';
    return new Date(date).toLocaleTimeString(undefined, options);
}

/**
 * Returns a combined localized date and time string in the given timezone
 */
export function formatDateTime(date: DateInput, options: ZonedOptions): string {
    if (!date) return '';
    return new Date(date).toLocaleString(undefined, options);
}

/**
 * Coarse "how long ago" for freshness lines ("just now", "12 min ago", "3 hr ago",
 * "2 d ago"). No timezone involved — it's a difference, not a wall-clock reading.
 * Deliberately coarse: it answers "is this stale?", not "exactly when?" — pair it
 * with formatDateTime when the precise instant matters.
 */
export function relTime(when: string | Date, now: Date | number = Date.now()): string {
    const ms = new Date(now).getTime() - new Date(when).getTime();
    const min = Math.floor(ms / 60000);
    if (min < 1) return "just now";
    if (min < 60) return `${min} min ago`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr} hr ago`;
    return `${Math.floor(hr / 24)} d ago`;
}

/**
 * Visit time range for display: "1:35 PM-2:19 PM (44 minutes)" once departed,
 * or "1:35 PM-" while still active (no end time, no length — too dynamic).
 * Times are shown without seconds.
 */
export function formatVisitRange(
    arrived: DateInput,
    departed: DateInput,
    timeZone: string,
): string {
    if (!arrived) return '';
    const hm: ZonedOptions = { timeZone, hour: 'numeric', minute: '2-digit' };
    const start = formatTime(arrived, hm);
    if (!departed) return `${start}-`;
    const mins = Math.round((new Date(departed).getTime() - new Date(arrived).getTime()) / 60000);
    return `${start}-${formatTime(departed, hm)} (${mins} minute${mins === 1 ? '' : 's'})`;
}

/**
 * Format a date as a value for an <input type="datetime-local"> (yyyy-MM-ddTHH:mm).
 *
 * NOTE: datetime-local is inherently local, so this uses the BROWSER's timezone. It deliberately does
 * NOT use APP_TIMEZONE; switching to that would change the displayed value.
 */
export function toDatetimeLocal(date: Date | string | number | null | undefined): string {
    if (!date) return '';
    const d = new Date(date);
    if (Number.isNaN(d.getTime())) return '';
    return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

/**
 * Parse an <input type="datetime-local"> value into a UTC ISO string. Inverse of toDatetimeLocal.
 * Returns '' for empty/invalid input.
 */
export function fromDatetimeLocal(value: string | null | undefined): string {
    if (!value) return '';
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return '';
    return d.toISOString();
}

/**
 * Format a calendar-date field (program dates, DOB, memberSince — `@db.Date`
 * columns, which Prisma reads back at UTC midnight) UTC-pinned, so the stored
 * calendar day renders unshifted in every zone. Counterpart to formatDate,
 * which is for instants. See docs/conventions.md, "A day is not a moment".
 */
export function formatDateOnly(date: Date | string | number | null | undefined, options?: Intl.DateTimeFormatOptions): string {
    if (!date) return '';
    return new Date(date).toLocaleDateString(undefined, { timeZone: 'UTC', ...options });
}

/**
 * Parse an <input type="date"> value ("yyyy-MM-dd") into the calendar-date
 * storage convention: UTC midnight (what `new Date` does to a bare date).
 * The single write-side seam for calendar dates; the `@db.Date` columns behind
 * it truncate anything timed that slips past. A value already carrying a time
 * parses as-is. A day the calendar lacks (`2026-02-31`), which `Date` would roll
 * into March, gives an Invalid Date; null means no value was given.
 * See docs/conventions.md, "A day is not a moment".
 */
export function parseDateOnly(value: string | null | undefined): Date | null {
    if (!value) return null;
    const m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(value);
    if (m) {
        const [year, month, day] = m.slice(1).map(Number);
        if (new Date(Date.UTC(year, month - 1, day)).getUTCDate() !== day) return new Date(NaN);
    }
    return new Date(value);
}

const YMD = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * A "yyyy-mm-dd" day at a server-local wall-clock `time` ("hh:mm:ss.sss"), for a
 * day-range filter's bounds. Null when the value is malformed or names a day the
 * calendar lacks (`2026-02-31`), which `Date` would otherwise roll into March.
 */
export function parseDayAt(value: string, time: string): Date | null {
    const m = YMD.exec(value);
    if (!m) return null;
    const d = new Date(`${value}T${time}`);
    const [year, month, day] = m.slice(1).map(Number);
    return d.getFullYear() === year && d.getMonth() + 1 === month && d.getDate() === day ? d : null;
}

const dayPartsByZone = new Map<string, Intl.DateTimeFormat>();

/** Numeric y/m/d parts of an instant in `timeZone`, one formatter per zone. */
function dayParts(timeZone: string): Intl.DateTimeFormat {
    let parts = dayPartsByZone.get(timeZone);
    if (!parts) {
        parts = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
        dayPartsByZone.set(timeZone, parts);
    }
    return parts;
}

/**
 * The calendar day an instant falls on in `timeZone`, as a UTC-midnight Date — the
 * storage shape of every `@db.Date` column. The sanctioned way to take a day from a
 * moment: the zone is named rather than inherited from the process.
 * See docs/conventions.md, "A day is not a moment".
 */
export function calendarDayIn(instant: Date | string | number, timeZone: string): Date {
    const p = Object.fromEntries(
        dayParts(timeZone).formatToParts(new Date(instant)).map(({ type, value }) => [type, value]),
    );
    return new Date(`${p.year}-${p.month}-${p.day}T00:00:00.000Z`);
}

/** The instant a calendar day (UTC midnight, the `@db.Date` shape) begins in `timeZone`: its local midnight. */
export function dayStartIn(day: Date, timeZone: string): Date {
    return fromZonedTime(`${day.toISOString().slice(0, 10)}T00:00:00`, timeZone);
}

/** An instant's wall-clock reading in `timeZone`, as if it were UTC, so readings subtract without clock changes. */
function wallClockMs(instant: Date, timeZone: string): number {
    return Date.parse(formatInTimeZone(instant, timeZone, "yyyy-MM-dd'T'HH:mm:ss.SSS'Z'"));
}

/**
 * Move `instant` by the days and wall-clock time between `from` and `to` in `timeZone`,
 * so a move across a daylight-saving change keeps its local time.
 */
export function shiftWallClock(instant: Date, from: Date, to: Date, timeZone: string): Date {
    const shiftMs = wallClockMs(to, timeZone) - wallClockMs(from, timeZone);
    if (shiftMs === 0) return instant;
    return fromZonedTime(new Date(wallClockMs(instant, timeZone) + shiftMs).toISOString().slice(0, -1), timeZone);
}

/**
 * Returns the calendar age in whole years for the given DOB, decremented if
 * the birthday hasn't happened yet as of `asOf`. Canonical implementation — use
 * this everywhere instead of inline epoch-diff age math.
 *
 * `asOf` is a calendar day: today in the organisation's zone (`orgToday()` on the
 * server, `useOrgTime().today()` in the browser), so a birthday rolls over at the
 * org's midnight on both sides. Program age gates pass the program's start date so
 * the bound is judged as-of when the program begins, not when the person happens to
 * register.
 *
 * Both sides are read via getUTC* because both are calendar dates stored at UTC
 * midnight — local fields off those instants read a day early west of UTC. A caller
 * passing `asOf` must therefore pass a day, not a moment.
 */
export function calculateAge(dob: Date | string, asOf: Date | string): number {
    const birthDate = new Date(dob);
    const today = new Date(asOf);
    let age = today.getUTCFullYear() - birthDate.getUTCFullYear();
    const m = today.getUTCMonth() - birthDate.getUTCMonth();
    if (m < 0 || (m === 0 && today.getUTCDate() < birthDate.getUTCDate())) age--;
    return age;
}

/**
 * Returns true if the person with the given DOB is under 18 years old (youth).
 * Canonical implementation — use this everywhere instead of inline age checks.
 *
 * Unknown (null/undefined) DOB resolves to `unknownIs`, default 'adult': UI and
 * household-lead callers rely on that (a null-DOB member stays promotable to
 * lead, blank forms don't show youth fields). Safety checks must pass
 * `{ unknownIs: 'youth' }` so missing data fails closed.
 */
export function isYouth(
    dob: Date | string | null | undefined,
    today: Date,
    opts?: { unknownIs?: 'youth' | 'adult' },
): boolean {
    if (!dob) return (opts?.unknownIs ?? 'adult') === 'youth';
    return calculateAge(dob, today) < 18;
}
