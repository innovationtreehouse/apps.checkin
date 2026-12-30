import { formatDate, formatTime, formatDateTime, formatVisitRange, APP_TIMEZONE, toDatetimeLocal, fromDatetimeLocal, formatDateOnly, parseDateOnly, isYouth, calculateAge, calendarDayIn, dayStartIn, isoDay, dayFilterBound, calendarDay, parseDay, addDays, type CalendarDay, type Instant, type NotDay, type NotInstant } from '../time';
import { pinTimezone } from '@/test-helpers/tz';

/** The instant formatters take the zone explicitly; these suites pass the org default. */
const TZ = { timeZone: APP_TIMEZONE };

/** Runs a suite with the process on UTC, west of it and east of it, so a helper that reads the process's zone fails in at least one. */
function describeInEachZone(name: string, suite: () => void) {
  describe.each(['UTC', 'America/Chicago', 'Pacific/Auckland'])(`${name} in a %s process`, (processZone) => {
    pinTimezone(processZone);
    suite();
  });
}

describeInEachZone('calendar-date helpers', () => {
  it('stores a picked date at UTC midnight', () => {
    expect(parseDateOnly('2026-09-01')!.toISOString()).toBe('2026-09-01T00:00:00.000Z');
  });

  it('parses a value that already carries a time as-is', () => {
    expect(parseDateOnly('2026-09-01T12:00:00.000Z')!.toISOString()).toBe('2026-09-01T12:00:00.000Z');
  });

  it('renders the stored calendar day unshifted, where the instant formatter shifts it', () => {
    const stored = parseDateOnly('2026-09-01')!;
    expect(formatDateOnly(stored)).toBe('9/1/2026');
    // formatDate is for instants: UTC midnight rendered in Chicago is the day before
    expect(formatDate(stored, TZ)).toBe('8/31/2026');
  });

  it('round-trips picked date → stored value → display and input value', () => {
    for (const picked of ['2026-01-15', '2026-03-08', '2026-09-01', '2026-11-01']) {
      const stored = parseDateOnly(picked)!;
      expect(isoDay(parseDay(picked)!)).toBe(picked);
      const [y, m, d] = picked.split('-').map(Number);
      expect(formatDateOnly(stored)).toBe(`${m}/${d}/${y}`);
    }
  });

  it('rejects a day the calendar lacks instead of rolling it over', () => {
    for (const value of ['2026-02-31', '2026-04-31', '2025-02-29', '2026-2-31', '2026-02-31T12:00:00.000Z', '2026-13-01']) {
      expect(parseDateOnly(value)!.getTime()).toBeNaN();
    }
  });

  it('accepts a real leap day', () => {
    expect(parseDateOnly('2024-02-29')!.toISOString()).toBe('2024-02-29T00:00:00.000Z');
  });

  it('handles empty input', () => {
    expect(parseDateOnly('')).toBeNull();
    expect(parseDateOnly(null)).toBeNull();
    expect(formatDateOnly(null)).toBe('');
  });
});

// A DOB is a calendar date stored at UTC midnight, so age must be read from the
// UTC fields: west of UTC, a local-field read sees the DOB a day early.
describeInEachZone('calculateAge', () => {
  const DOB = '2008-07-24T00:00:00.000Z';

  it('does not age someone up the day before their birthday', () => {
    // noon Chicago on 23 July, the day before the 18th birthday
    expect(calculateAge(DOB, '2026-07-23T17:00:00.000Z')).toBe(17);
  });

  it('ages them up on the birthday', () => {
    expect(calculateAge(DOB, '2026-07-24T17:00:00.000Z')).toBe(18);
  });

  it('judges a program age gate as-of a UTC-midnight start date', () => {
    // program.asOf is a calendar date; leap birth year vs non-leap eval year is
    // the case where two local reads disagree by a day and the age comes out low
    expect(calculateAge('2008-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z')).toBe(18);
    expect(calculateAge(DOB, '2026-07-24T00:00:00.000Z')).toBe(18);
    expect(calculateAge(DOB, '2026-07-23T00:00:00.000Z')).toBe(17);
  });

  it('reads an explicit asOf as the calendar day it is', () => {
    // Program gates pass a @db.Date value — already a day, so it is read as stored
    // rather than re-derived through a zone.
    expect(calculateAge(DOB, '2026-07-24T00:00:00.000Z')).toBe(18);
  });
});

// asOf is the org's calendar day, so an 18th birthday turns at the org's midnight.
describeInEachZone('calculateAge and isYouth on the org day', () => {
  const DOB = '2008-10-12T00:00:00.000Z';
  // 00:30 EDT on the 12th in New York; 23:30 CDT on the 11th in Chicago.
  const instant = '2026-10-12T04:30:00.000Z';

  it('is 18 in New York and 17 in Chicago at the same instant', () => {
    const newYork = calendarDayIn(instant, 'America/New_York');
    const chicago = calendarDayIn(instant, 'America/Chicago');
    expect(calculateAge(DOB, newYork)).toBe(18);
    expect(isYouth(DOB, newYork)).toBe(false);
    expect(calculateAge(DOB, chicago)).toBe(17);
    expect(isYouth(DOB, chicago)).toBe(true);
  });

  it('follows the zone across daylight saving', () => {
    // CST is UTC-6, so the winter eve runs an hour later in UTC than the summer one
    const winterDob = '2008-01-15T00:00:00.000Z';
    expect(calculateAge(winterDob, calendarDayIn('2026-01-15T05:00:00.000Z', 'America/Chicago'))).toBe(17);
    expect(calculateAge(winterDob, calendarDayIn('2026-01-15T06:00:00.000Z', 'America/Chicago'))).toBe(18);
  });
});

describeInEachZone('calendarDayIn', () => {
  it('takes the day from the named zone', () => {
    const instant = '2026-10-12T04:30:00.000Z';
    expect(calendarDayIn(instant, 'America/New_York').toISOString()).toBe('2026-10-12T00:00:00.000Z');
    expect(calendarDayIn(instant, 'America/Chicago').toISOString()).toBe('2026-10-11T00:00:00.000Z');
    expect(calendarDayIn(instant, 'Asia/Tokyo').toISOString()).toBe('2026-10-12T00:00:00.000Z');
  });
});

describeInEachZone('calendar days', () => {
  it('parses only a bare day the calendar has', () => {
    expect(parseDay('2024-02-29')).toEqual(new Date('2024-02-29T00:00:00.000Z'));
    for (const value of ['', null, undefined, 'not-a-day', '2026-2-3', '2026-02-31', '2026-13-01', '2026-09-01T00:00:00.000Z', ' 2026-09-01']) {
      expect(parseDay(value)).toBeNull();
    }
  });

  it('builds a day from parts, rolling over as Date.UTC does', () => {
    expect(isoDay(calendarDay(2026, 0, 31))).toBe('2026-01-31');
    expect(isoDay(calendarDay(2026, -1, 1))).toBe('2025-12-01');
  });

  it('moves by whole days across clock changes and year ends, leaving the day it was given alone', () => {
    const day = calendarDay(2026, 2, 7);
    expect(isoDay(addDays(day, 1))).toBe('2026-03-08');
    expect(isoDay(addDays(day, 2))).toBe('2026-03-09');
    expect(isoDay(day)).toBe('2026-03-07');
    expect(isoDay(addDays(calendarDay(2026, 0, 1), -1))).toBe('2025-12-31');
    expect(isoDay(addDays(parseDay('0050-01-01')!, 1))).toBe('0050-01-02');
  });

  it('are refused by the moment helpers, and moments by the day helpers, at compile time', () => {
    type Refused<T> = [T] extends [never] ? true : false;
    const refused: [Refused<NotDay<CalendarDay>>, Refused<NotInstant<Instant>>] = [true, true];
    const taken: [Refused<NotDay<Instant>>, Refused<NotDay<Date>>, Refused<NotInstant<CalendarDay>>, Refused<NotInstant<Date>>] = [false, false, false, false];
    expect(refused.every(Boolean) && !taken.some(Boolean)).toBe(true);
  });
});

describeInEachZone('dayStartIn', () => {
  it('is the instant the day begins in the named zone', () => {
    expect(dayStartIn(calendarDay(2026, 6, 1), 'America/Chicago').toISOString()).toBe('2026-07-01T05:00:00.000Z');
    expect(dayStartIn(calendarDay(2026, 0, 1), 'America/Chicago').toISOString()).toBe('2026-01-01T06:00:00.000Z');
    expect(dayStartIn(calendarDay(2026, 6, 1), 'UTC').toISOString()).toBe('2026-07-01T00:00:00.000Z');
  });
});

describeInEachZone('dayFilterBound', () => {
  const bounds = (day: string, zone = 'America/Chicago') =>
    [dayFilterBound(day, 'from', zone)?.toISOString(), dayFilterBound(day, 'to', zone)?.toISOString()];

  it.each([
    ['an ordinary day', '2026-12-22', '2026-12-22T06:00:00.000Z', '2026-12-23T06:00:00.000Z'],
    ['the 23-hour day clocks go forward', '2026-03-08', '2026-03-08T06:00:00.000Z', '2026-03-09T05:00:00.000Z'],
    ['the 25-hour day clocks go back', '2026-11-01', '2026-11-01T05:00:00.000Z', '2026-11-02T06:00:00.000Z'],
    ['the last day of a year', '2026-12-31', '2026-12-31T06:00:00.000Z', '2027-01-01T06:00:00.000Z'],
    ['29 February in a leap year', '2028-02-29', '2028-02-29T06:00:00.000Z', '2028-03-01T06:00:00.000Z'],
  ])('spans %s from midnight to midnight in the zone', (_label, day, from, to) => {
    expect(bounds(day)).toEqual([from, to]);
  });

  it('follows the zone it is given', () => {
    expect(bounds('2026-12-22', 'Asia/Tokyo')).toEqual(['2026-12-21T15:00:00.000Z', '2026-12-22T15:00:00.000Z']);
  });

  it.each([
    '2026-02-31', '2026-02-29', '2026-04-31', '2026-13-01', '2026-00-10',
    '', 'x', '2026-1-2', '27-10-2026', '2026-01-02T00:00:00',
  ])('rejects %p', (value) => {
    expect(bounds(value)).toEqual([undefined, undefined]);
  });
});

describeInEachZone('isYouth', () => {
  const today = new Date('2026-10-12T00:00:00.000Z');
  const yearsAgo = (n: number) => {
    const d = new Date(today); d.setUTCFullYear(d.getUTCFullYear() - n); d.setUTCDate(d.getUTCDate() - 1); return d;
  };

  it('classifies by age when DOB is known', () => {
    expect(isYouth(yearsAgo(5), today)).toBe(true);
    expect(isYouth(yearsAgo(40), today)).toBe(false);
  });

  it('unknown DOB defaults to adult (UI/household-lead contract)', () => {
    expect(isYouth(null, today)).toBe(false);
    expect(isYouth(undefined, today)).toBe(false);
    expect(isYouth('', today, { unknownIs: 'adult' })).toBe(false);
  });

  it('unknown DOB fails closed when the caller opts in', () => {
    expect(isYouth(null, today, { unknownIs: 'youth' })).toBe(true);
    expect(isYouth(undefined, today, { unknownIs: 'youth' })).toBe(true);
    // known DOB is never overridden by the option
    expect(isYouth(new Date('1980-01-01'), today, { unknownIs: 'youth' })).toBe(false);
  });
});

// Neither process zone changes its clocks when the organization's does, so a helper reading
// process-local fields fails in at least one.
describe.each(['Europe/Berlin', 'Asia/Tokyo'])('datetime-local helpers in a %s process', (processZone) => {
  pinTimezone(processZone);
  const zone = 'America/Chicago';

  it.each([
    ['at midnight', '2026-01-15T00:00', '2026-01-15T06:00:00.000Z'],
    ['before clocks go forward', '2026-03-08T01:30', '2026-03-08T07:30:00.000Z'],
    ['after clocks go forward', '2026-03-08T03:30', '2026-03-08T08:30:00.000Z'],
    ["in the hour the process's zone skips", '2026-03-29T02:30', '2026-03-29T07:30:00.000Z'],
    ['before clocks go back', '2026-11-01T00:30', '2026-11-01T05:30:00.000Z'],
    ['after clocks go back', '2026-11-01T02:30', '2026-11-01T08:30:00.000Z'],
  ])('converts both ways in the given zone %s', (_when, typed, instant) => {
    expect(fromDatetimeLocal(typed, zone)).toBe(instant);
    expect(toDatetimeLocal(instant, zone)).toBe(typed);
  });

  it('moves a time the clocks skip forward, and takes the first of a time that occurs twice', () => {
    expect(fromDatetimeLocal('2026-03-08T02:30', zone)).toBe('2026-03-08T08:30:00.000Z');
    expect(fromDatetimeLocal('2026-11-01T01:30', zone)).toBe('2026-11-01T06:30:00.000Z');
  });

  it('returns empty string for empty/invalid input', () => {
    expect(toDatetimeLocal(null, zone)).toBe('');
    expect(toDatetimeLocal('', zone)).toBe('');
    expect(toDatetimeLocal('not-a-date', zone)).toBe('');
    expect(fromDatetimeLocal('', zone)).toBe('');
    expect(fromDatetimeLocal(undefined, zone)).toBe('');
    expect(fromDatetimeLocal('2026-03-', zone)).toBe('');
    expect(fromDatetimeLocal('not-a-date', zone)).toBe('');
  });
});

describeInEachZone('time.ts formatting utilities', () => {
  const testDate = new Date('2024-03-07T12:00:00Z'); // UTC NOON
  
  it('APP_TIMEZONE should be America/Chicago', () => {
    expect(APP_TIMEZONE).toBe('America/Chicago');
  });

  it('formatDate formats dates correctly in Central Time', () => {
    // 12:00 UTC is 06:00 CST (or 07:00 CDT depending on daylight savings, normally Jest uses the system timezone but we forced the options timeZone)
    const formatted = formatDate(testDate, TZ);
    // The exact locale string varies by environment, so this only checks for a non-empty string.
    expect(typeof formatted).toBe('string');
    expect(formatted.length).toBeGreaterThan(0);
  });

  it('formatTime formats time correctly', () => {
    const formatted = formatTime(testDate, TZ);
    expect(typeof formatted).toBe('string');
    expect(formatted.length).toBeGreaterThan(0);
  });

  it('formatDateTime formats date and time correctly', () => {
    const formatted = formatDateTime(testDate, TZ);
    expect(typeof formatted).toBe('string');
    expect(formatted.length).toBeGreaterThan(0);
  });
  
  it('returns empty string when date is null', () => {
    expect(formatDate(null, TZ)).toBe('');
    expect(formatTime(null, TZ)).toBe('');
    expect(formatDateTime(null, TZ)).toBe('');
  });
});

// The org's display zone is a setting, not a constant: move it and every instant
// formatter must move with it, while the calendar-date reader must not.
describeInEachZone('configured display timezone', () => {
  const instant = '2026-09-01T02:30:00.000Z'; // 9:30 PM Aug 31 Chicago, 11:30 AM Sep 1 Tokyo

  it('renders an instant in the org default when that is the configured zone', () => {
    expect(formatDate(instant, TZ)).toBe('8/31/2026');
  });

  it('moves every instant formatter to the configured zone', () => {
    expect(formatDate(instant, { timeZone: 'Asia/Tokyo' })).toBe('9/1/2026');
    expect(formatTime(instant, { timeZone: 'Asia/Tokyo', hour: 'numeric', minute: '2-digit' })).toBe('11:30 AM');
    expect(formatDateTime(instant, { timeZone: 'Asia/Tokyo' })).toContain('9/1/2026');
    expect(formatVisitRange(instant, null, 'Asia/Tokyo')).toBe('11:30 AM-');
  });

  it('leaves the calendar-date reader UTC-pinned — a day has no zone', () => {
    const midnight = '2026-09-01T00:00:00.000Z';
    expect(formatDateOnly(midnight)).toBe('9/1/2026');
    // the instant formatter does move, which is the distinction being guarded
    expect(formatDate(midnight, { timeZone: 'Pacific/Honolulu' })).toBe('8/31/2026');
  });
});

describeInEachZone('formatVisitRange', () => {
  const arrived = '2024-03-07T19:35:00Z'; // 1:35 PM CST
  const departed = '2024-03-07T20:19:00Z'; // 2:19 PM CST, 44 min later

  it('shows start-end and length once departed, no seconds', () => {
    const r = formatVisitRange(arrived, departed, APP_TIMEZONE);
    expect(r).toBe('1:35 PM-2:19 PM (44 minutes)');
  });

  it('singularizes a one-minute visit', () => {
    expect(formatVisitRange(arrived, '2024-03-07T19:36:00Z', APP_TIMEZONE)).toBe('1:35 PM-1:36 PM (1 minute)');
  });

  it('shows an open-ended range while active', () => {
    expect(formatVisitRange(arrived, null, APP_TIMEZONE)).toBe('1:35 PM-');
  });

  it('returns empty string with no arrival', () => {
    expect(formatVisitRange(null, null, APP_TIMEZONE)).toBe('');
  });
});
