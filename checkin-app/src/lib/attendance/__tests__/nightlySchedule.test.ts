/**
 * @jest-environment node
 */
import { firstScheduledCloseAfter, parseNightlySchedule, type DailyClose } from '../nightlySchedule';

const ENTRIES = [
    { job: 'nightly', schedule: 'cron(50 22 * * ? *)', timezone: 'America/Chicago' },
    { job: 'post-event-emails', schedule: 'rate(15 minutes)', timezone: 'America/Chicago' },
];
const CHICAGO_2250: DailyClose = { hour: 22, minute: 50, timeZone: 'America/Chicago' };

afterEach(() => jest.restoreAllMocks());

describe('parseNightlySchedule', () => {
    beforeEach(() => {
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        jest.spyOn(console, 'info').mockImplementation(() => {});
    });

    it('reads the nightly entry', () => {
        expect(parseNightlySchedule(JSON.stringify(ENTRIES))).toEqual(CHICAGO_2250);
    });

    it('reads a schedule with no zone as UTC, as AWS Scheduler does', () => {
        expect(parseNightlySchedule(JSON.stringify([{ job: 'nightly', schedule: 'cron(5 3 ? * * *)' }])))
            .toEqual({ hour: 3, minute: 5, timeZone: 'UTC' });
    });

    it('is no schedule, logged, when unset or with no nightly entry', () => {
        expect(parseNightlySchedule(null)).toBeNull();
        expect(console.info).toHaveBeenCalledWith(expect.stringContaining('unset'));
        expect(parseNightlySchedule(JSON.stringify(ENTRIES.slice(1)))).toBeNull();
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('no nightly entry'));
    });

    it.each([
        ['not JSON', 'cron(50 22 * * ? *)'],
        ['not a list', JSON.stringify(ENTRIES[0])],
        ['a rate', JSON.stringify([{ job: 'nightly', schedule: 'rate(1 day)', timezone: 'UTC' }])],
        ['five fields', JSON.stringify([{ job: 'nightly', schedule: 'cron(50 22 * * ?)', timezone: 'UTC' }])],
        ['an hour range', JSON.stringify([{ job: 'nightly', schedule: 'cron(50 22-23 * * ? *)', timezone: 'UTC' }])],
        ['hour 24', JSON.stringify([{ job: 'nightly', schedule: 'cron(50 24 * * ? *)', timezone: 'UTC' }])],
        ['weekdays only', JSON.stringify([{ job: 'nightly', schedule: 'cron(50 22 ? * MON-FRI *)', timezone: 'UTC' }])],
        ['an unknown zone', JSON.stringify([{ job: 'nightly', schedule: 'cron(50 22 * * ? *)', timezone: 'Mars/Olympus' }])],
    ])('is no schedule, logged, never thrown, for %s', (_name, raw) => {
        expect(parseNightlySchedule(raw)).toBeNull();
        expect(console.warn).toHaveBeenCalledTimes(1);
    });
});

describe('nightlySchedule', () => {
    it('reads CRON_SCHEDULES once per process', () => {
        const info = jest.spyOn(console, 'info').mockImplementation(() => {});
        const saved = process.env.CRON_SCHEDULES;
        delete process.env.CRON_SCHEDULES;
        try {
            jest.isolateModules(() => {
                const { nightlySchedule } = jest.requireActual<typeof import('../nightlySchedule')>('../nightlySchedule');
                expect(nightlySchedule()).toBeNull();
                process.env.CRON_SCHEDULES = JSON.stringify(ENTRIES);
                expect(nightlySchedule()).toBeNull();
            });
            expect(info).toHaveBeenCalledTimes(1);
            jest.isolateModules(() => {
                const { nightlySchedule } = jest.requireActual<typeof import('../nightlySchedule')>('../nightlySchedule');
                expect(nightlySchedule()).toEqual(CHICAGO_2250);
            });
        } finally {
            if (saved === undefined) delete process.env.CRON_SCHEDULES;
            else process.env.CRON_SCHEDULES = saved;
        }
    });
});

describe('firstScheduledCloseAfter', () => {
    const after = (iso: string) => firstScheduledCloseAfter(new Date(iso), CHICAGO_2250).toISOString();

    it('is the same evening for an arrival before the close', () => {
        // 10:00 CST arrival; 22:50 CST is 04:50Z the next day.
        expect(after('2026-12-11T16:00:00Z')).toBe('2026-12-12T04:50:00.000Z');
    });

    it('is the next evening for an arrival after the close', () => {
        expect(after('2026-12-12T05:00:00Z')).toBe('2026-12-13T04:50:00.000Z');
    });

    it('is the next evening for an arrival exactly at the close', () => {
        expect(after('2026-12-12T04:50:00Z')).toBe('2026-12-13T04:50:00.000Z');
    });

    it('keeps 22:50 local across the spring changeover', () => {
        // 2026-03-08: CST (UTC-6) becomes CDT (UTC-5) at 02:00.
        expect(after('2026-03-08T05:00:00Z')).toBe('2026-03-09T03:50:00.000Z');
        expect(after('2026-03-08T15:00:00Z')).toBe('2026-03-09T03:50:00.000Z');
    });

    it('keeps 22:50 local across the autumn changeover', () => {
        // 2026-11-01: CDT (UTC-5) becomes CST (UTC-6) at 02:00.
        expect(after('2026-11-01T04:00:00Z')).toBe('2026-11-02T04:50:00.000Z');
        expect(after('2026-10-31T15:00:00Z')).toBe('2026-11-01T03:50:00.000Z');
    });
});
