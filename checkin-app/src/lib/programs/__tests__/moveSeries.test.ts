/**
 * @jest-environment node
 *
 * Moving a session and every later one keeps each session's org-local time across a daylight-saving change.
 */

import prisma from '@/lib/prisma';
import { formatInTimeZone } from 'date-fns-tz';
import { editEventTime, type EventEditContext } from '@/lib/programs/events';

const ZONE = 'America/Chicago';

jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        event: { findMany: jest.fn(), update: jest.fn() },
        $transaction: jest.fn(),
    },
}));
jest.mock('@/lib/appSettings', () => ({
    ...jest.requireActual('@/lib/appSettings'),
    resolveDisplayTimezone: async () => 'America/Chicago',
}));

const session = (id: number, startAt: string, endAt: string) => ({
    id, programId: 3, name: 'Robotics', recurringGroupId: 'series-1', startAt: new Date(startAt), endAt: new Date(endAt),
});
type Session = ReturnType<typeof session>;

const move = (series: Session[], startAt: string, endAt?: string) => {
    (prisma.event.findMany as jest.Mock).mockResolvedValue(series);
    const ctx = { event: series[0], actorId: 7, isSysAdminOrBoard: true, isLeadMentor: false, isCoreVolunteer: false };
    return editEventTime(ctx as unknown as EventEditContext, { action: 'editTime', applyToFuture: true, startAt, endAt });
};

const local = (d: Date) => formatInTimeZone(d, ZONE, 'yyyy-MM-dd HH:mm');
const written = () => (prisma.event.update as jest.Mock).mock.calls.map(
    ([{ where, data }]) => [where.id, local(data.startAt), local(data.endAt)],
);

beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-01-01T00:00:00Z'));
});
afterEach(() => {
    jest.restoreAllMocks();
});

// In 2026 Chicago is UTC-5 from Mar 8 to Nov 1, and UTC-6 otherwise.
it('keeps local times when the edited session itself moves across the change', async () => {
    const series = [
        session(1, '2026-10-31T18:00:00Z', '2026-10-31T20:00:00Z'),
        session(2, '2026-11-07T19:00:00Z', '2026-11-07T21:00:00Z'),
    ];

    expect(await move(series, '2026-11-02T19:00:00Z', '2026-11-02T21:00:00Z')).toEqual({ ok: true, value: { count: 2 } });

    expect(written()).toEqual([
        [1, '2026-11-02 13:00', '2026-11-02 15:00'],
        [2, '2026-11-09 13:00', '2026-11-09 15:00'],
    ]);
});

it('keeps local times when only a later session moves across the change', async () => {
    const series = [
        session(1, '2026-10-24T18:00:00Z', '2026-10-24T20:00:00Z'),
        session(2, '2026-10-31T18:00:00Z', '2026-10-31T20:00:00Z'),
        session(3, '2026-11-07T19:00:00Z', '2026-11-07T21:00:00Z'),
    ];

    await move(series, '2026-10-26T18:30:00Z', '2026-10-26T20:30:00Z');

    expect(written()).toEqual([
        [1, '2026-10-26 13:30', '2026-10-26 15:30'],
        [2, '2026-11-02 13:30', '2026-11-02 15:30'],
        [3, '2026-11-09 13:30', '2026-11-09 15:30'],
    ]);
});

it('keeps local times across the spring change', async () => {
    const series = [
        session(1, '2026-02-28T19:00:00Z', '2026-02-28T21:00:00Z'),
        session(2, '2026-03-07T19:00:00Z', '2026-03-07T21:00:00Z'),
    ];

    await move(series, '2026-03-02T19:00:00Z', '2026-03-02T21:00:00Z');

    expect(written()).toEqual([
        [1, '2026-03-02 13:00', '2026-03-02 15:00'],
        [2, '2026-03-09 13:00', '2026-03-09 15:00'],
    ]);
});

it('moves nothing when a later, shorter session would end before it starts', async () => {
    const series = [
        session(1, '2026-10-24T18:00:00Z', '2026-10-24T20:00:00Z'),
        session(2, '2026-11-07T19:00:00Z', '2026-11-07T19:30:00Z'),
    ];

    expect(await move(series, '2026-10-24T19:00:00Z')).toMatchObject({ ok: false, refusal: 'invalid' });

    expect(prisma.event.update).not.toHaveBeenCalled();
});
