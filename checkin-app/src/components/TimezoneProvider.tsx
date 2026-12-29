"use client";

import { createContext, useContext, useMemo } from 'react';
import { OrgTimeZoneProvider } from '@checkin/component-ui';
import {
    APP_TIMEZONE,
    calendarDayIn,
    formatDate,
    formatDateTime,
    formatTime,
    formatVisitRange,
    fromDatetimeLocal,
    toDatetimeLocal,
    type DateInput,
    type NotDay,
} from '@/lib/time';

/**
 * Carries the organisation's configured display timezone (AppSettings.timezone) into
 * client components. The root layout (a server component) resolves it per request and
 * feeds it in here; leaf components read it via `useOrgTime()`, and library pages via
 * component-ui's `useOrgTimeZone()`.
 *
 * Context rather than module state: on the server one module instance is shared by every
 * concurrent request, so an installed value belongs to whichever request wrote it last.
 */
const TimezoneContext = createContext<string>(APP_TIMEZONE);

export function TimezoneProvider({ value, children }: { value: string; children: React.ReactNode }) {
    const timeZone = value || APP_TIMEZONE;
    return (
        <TimezoneContext.Provider value={timeZone}>
            <OrgTimeZoneProvider value={timeZone}>{children}</OrgTimeZoneProvider>
        </TimezoneContext.Provider>
    );
}

/** The organisation's display timezone for this render tree. */
export function useDisplayTimezone(): string {
    return useContext(TimezoneContext);
}

type ZoneFreeOptions = Omit<Intl.DateTimeFormatOptions, 'timeZone'>;

/**
 * The instant formatters and `datetime-local` converters bound to this tree's configured zone — the client-side seam
 * for `lib/time`, whose raw formatters take the zone explicitly. Safe to call from
 * render bodies, memos and callbacks, since it returns plain functions.
 *
 * `timeZone` is omitted from the options: the tree's zone always wins, so accepting
 * one and discarding it would be the same silent-wrong-zone footgun this seam closes.
 */
export function useOrgTime() {
    const timeZone = useDisplayTimezone();
    return useMemo(
        () => ({
            formatDate: <T extends DateInput>(date: NotDay<T>, options?: ZoneFreeOptions) =>
                formatDate<DateInput>(date, { ...options, timeZone }),
            formatTime: <T extends DateInput>(date: NotDay<T>, options?: ZoneFreeOptions) =>
                formatTime<DateInput>(date, { ...options, timeZone }),
            formatDateTime: <T extends DateInput>(date: NotDay<T>, options?: ZoneFreeOptions) =>
                formatDateTime<DateInput>(date, { ...options, timeZone }),
            formatVisitRange: (arrived: DateInput, departed?: DateInput) =>
                formatVisitRange(arrived, departed, timeZone),
            /** An instant as a `datetime-local` input's value, in this tree's zone. */
            toDatetimeLocal: (date: DateInput) => toDatetimeLocal(date, timeZone),
            /** The UTC ISO instant a `datetime-local` value names in this tree's zone; '' when empty or invalid. */
            fromDatetimeLocal: (value: string | null | undefined) => fromDatetimeLocal(value, timeZone),
            /**
             * The instant a visit form's time box stands for: `stored`, seconds included, while the box still
             * shows it. A value that names no instant comes back as typed, so a check can tell it from a blank.
             */
            boxInstant: (value: string, stored?: string | null) =>
                stored && value === toDatetimeLocal(stored, timeZone) ? stored : fromDatetimeLocal(value, timeZone) || value,
            /** Today's calendar day in this tree's zone, at UTC midnight (the `@db.Date` shape). */
            today: () => calendarDayIn(new Date(), timeZone),
        }),
        [timeZone],
    );
}
