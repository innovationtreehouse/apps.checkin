/**
 * @jest-environment node
 *
 * Moving one session of a series moves the later ones by days and wall-clock time in the
 * organization's zone, so a clock change between sessions does not move their hour.
 */

import prisma from '@/lib/prisma';
import { editEventTime, type EventEditContext } from '@/lib/programs/events';

jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        event: { findMany: jest.fn(), update: jest.fn() },
        $transaction: jest.fn(),
    },
}));

jest.mock('@/lib/appSettings', () => ({ resolveDisplayTimezone: async () => 'America/Chicago' }));

type Span = [start: string, end: string];

/** Edit the first of `sessions` to `to` with the series, and return the refusal or every saved span. */
async function moveSeries(sessions: Span[], to: Partial<{ startAt: string; endAt: string }>) {
    const events = sessions.map(([start, end], i) => ({
        id: i + 1, recurringGroupId: 'series-1', startAt: new Date(start), endAt: new Date(end),
    }));
    (prisma.event.findMany as jest.Mock).mockResolvedValue(events);
    const ctx = { event: events[0], actorId: 7, isSysAdminOrBoard: true } as unknown as EventEditContext;

    const result = await editEventTime(ctx, { action: 'editTime', applyToFuture: true, ...to });
    if (!result.ok) return result.message;
    return (prisma.event.update as jest.Mock).mock.calls.map(([{ data }]) => [data.startAt, data.endAt]);
}

const spans = (...expected: Span[]) => expected.map(([start, end]) => [new Date(start), new Date(end)]);

beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers({ now: new Date('2026-09-01T00:00:00Z') });
});

afterEach(() => jest.useRealTimers());

it('keeps 18:00 when the edited session moves across the autumn clock change', async () => {
    // Sat 31 Oct to Sun 1 Nov; the later session goes from Sat 7 Nov to Sun 8 Nov.
    expect(await moveSeries(
        [['2026-10-31T18:00:00-05:00', '2026-10-31T20:00:00-05:00'], ['2026-11-07T18:00:00-06:00', '2026-11-07T20:00:00-06:00']],
        { startAt: '2026-11-01T18:00:00-06:00', endAt: '2026-11-01T20:00:00-06:00' },
    )).toEqual(spans(
        ['2026-11-01T18:00:00-06:00', '2026-11-01T20:00:00-06:00'],
        ['2026-11-08T18:00:00-06:00', '2026-11-08T20:00:00-06:00'],
    ));
});

it('keeps 18:00 when the edited session moves across the spring clock change', async () => {
    // Sat 13 Mar to Sun 14 Mar; the later session goes from Sat 20 Mar to Sun 21 Mar.
    expect(await moveSeries(
        [['2027-03-13T18:00:00-06:00', '2027-03-13T20:00:00-06:00'], ['2027-03-20T18:00:00-05:00', '2027-03-20T20:00:00-05:00']],
        { startAt: '2027-03-14T18:00:00-05:00', endAt: '2027-03-14T20:00:00-05:00' },
    )).toEqual(spans(
        ['2027-03-14T18:00:00-05:00', '2027-03-14T20:00:00-05:00'],
        ['2027-03-21T18:00:00-05:00', '2027-03-21T20:00:00-05:00'],
    ));
});

it('shifts start and end separately when no clock change is involved', async () => {
    expect(await moveSeries(
        [['2026-10-03T18:00:00-05:00', '2026-10-03T20:00:00-05:00'], ['2026-10-10T18:00:00-05:00', '2026-10-10T20:00:00-05:00']],
        { startAt: '2026-10-04T17:30:00-05:00', endAt: '2026-10-04T21:00:00-05:00' },
    )).toEqual(spans(
        ['2026-10-04T17:30:00-05:00', '2026-10-04T21:00:00-05:00'],
        ['2026-10-11T17:30:00-05:00', '2026-10-11T21:00:00-05:00'],
    ));
});

it('keeps both wall-clock times of a later session that crosses midnight into the clock change', async () => {
    // Fri to Sat; the later session then runs Sat 31 Oct 22:00 to Sun 1 Nov 06:00.
    expect(await moveSeries(
        [['2026-10-23T22:00:00-05:00', '2026-10-24T06:00:00-05:00'], ['2026-10-30T22:00:00-05:00', '2026-10-31T06:00:00-05:00']],
        { startAt: '2026-10-24T22:00:00-05:00', endAt: '2026-10-25T06:00:00-05:00' },
    )).toEqual(spans(
        ['2026-10-24T22:00:00-05:00', '2026-10-25T06:00:00-05:00'],
        ['2026-10-31T22:00:00-05:00', '2026-11-01T06:00:00-06:00'],
    ));
});

it('lands a time in the skipped spring hour one hour earlier', async () => {
    // The later session would start at 02:30 on Sun 14 Mar, which the clock skips.
    expect(await moveSeries(
        [['2027-03-06T02:30:00-06:00', '2027-03-06T05:00:00-06:00'], ['2027-03-13T02:30:00-06:00', '2027-03-13T05:00:00-06:00']],
        { startAt: '2027-03-07T02:30:00-06:00', endAt: '2027-03-07T05:00:00-06:00' },
    )).toEqual(spans(
        ['2027-03-07T02:30:00-06:00', '2027-03-07T05:00:00-06:00'],
        ['2027-03-14T01:30:00-06:00', '2027-03-14T05:00:00-05:00'],
    ));
});

it('refuses the whole series when a shifted session would end before it starts', async () => {
    expect(await moveSeries(
        [['2026-10-03T18:00:00-05:00', '2026-10-03T21:00:00-05:00'], ['2026-10-10T18:00:00-05:00', '2026-10-10T19:00:00-05:00']],
        { startAt: '2026-10-03T19:30:00-05:00' },
    )).toBe('Event end time must be after start time');
    expect(prisma.event.update).not.toHaveBeenCalled();
});
