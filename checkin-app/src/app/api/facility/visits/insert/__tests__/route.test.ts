/**
 * @jest-environment node
 */
/**
 * POST /api/facility/visits/insert through the real handler(): staff record a
 * closed visit for someone else, with its IN/OUT presence events and audit row
 * in the same transaction.
 */
import type { NextRequest } from 'next/server';
import { getServerSession } from 'next-auth/next';
import { POST } from '../route';

jest.mock('@/lib/supervisionHistory', () => ({ correctionSpan: () => null, twoDeepProbe: async () => ({ after: async () => ({}) }) }));
jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/attendanceTransitions', () => ({ findAssociatedEventAt: jest.fn().mockResolvedValue(null) }));
jest.mock('@/lib/visit/scope', () => ({ assertStaffMayChangeVisitsOf: jest.fn().mockResolvedValue(undefined) }));

const tx = {
    $executeRaw: jest.fn(),
    visit: { findMany: jest.fn(), create: jest.fn() },
    presenceEvent: { create: jest.fn() },
    auditLog: { create: jest.fn() },
};
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        person: { findFirst: jest.fn().mockResolvedValue({ id: 2 }) },
        $transaction: (fn: (t: typeof tx) => unknown) => fn(tx),
    },
}));

const ARRIVED = new Date('2026-11-01T14:00:00Z');
const DEPARTED = new Date('2026-11-01T16:00:00Z');

const req = (body: unknown) =>
    new Request('http://localhost/api/facility/visits/insert', {
        method: 'POST',
        body: JSON.stringify(body),
    }) as unknown as NextRequest;

beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(getServerSession).mockResolvedValue({ user: { id: 5, isBoardMember: true } });
    tx.visit.findMany.mockResolvedValue([]);
    tx.visit.create.mockImplementation(async (args: { data: Record<string, unknown> }) => ({
        id: 31, deletedAt: null, deletedById: null, ...args.data,
    }));
    tx.presenceEvent.create.mockResolvedValue({});
    tx.auditLog.create.mockResolvedValue({});
});

it('writes an IN and an OUT presence event for the inserted visit', async () => {
    const res = await POST(req({ personId: 2, arrivedAt: ARRIVED.toISOString(), departedAt: DEPARTED.toISOString() }));

    expect(res.status).toBe(200);
    expect(tx.presenceEvent.create).toHaveBeenCalledTimes(2);
    expect(tx.presenceEvent.create).toHaveBeenNthCalledWith(1, {
        data: expect.objectContaining({ personId: 2, occurredAt: ARRIVED, direction: 'IN', source: 'TYPED', classification: 'PROJECTED', visitId: 31 }),
    });
    expect(tx.presenceEvent.create).toHaveBeenNthCalledWith(2, {
        data: expect.objectContaining({ personId: 2, occurredAt: DEPARTED, direction: 'OUT', source: 'TYPED', classification: 'PROJECTED', visitId: 31 }),
    });
    expect(tx.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ action: 'CREATE', affectedEntityId: 31, secondaryAffectedEntity: 2 }),
    });
});

it.each([
    ['a departure before the arrival', '2026-11-01T13:00:00Z', 'Departure time must be after arrival time'],
    ['a visit longer than 24 hours', '2026-11-02T14:00:01Z', 'A visit cannot be longer than 24 hours.'],
])('refuses %s with a 400 and records nothing', async (_case, departedAt, message) => {
    const res = await POST(req({ personId: 2, arrivedAt: ARRIVED.toISOString(), departedAt }));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: message });
    expect(tx.visit.create).not.toHaveBeenCalled();
});

it('scores an insert that overlaps nothing closed as 0, not flagged', async () => {
    await POST(req({ personId: 2, arrivedAt: ARRIVED.toISOString(), departedAt: DEPARTED.toISOString() }));

    expect(tx.auditLog.create.mock.calls[0][0].data.newData).toMatchObject({
        type: 'staff_entry', significance: { score: 0, flagged: false },
    });
    expect(tx.auditLog.create.mock.calls[0][0].data.newData).not.toHaveProperty('overlapsVisitIds');
});

it('flags an insert that overlaps a closed visit for the corrections review', async () => {
    tx.visit.findMany.mockResolvedValue([{ id: 13, arrivedAt: new Date('2026-11-01T15:00:00Z'), departedAt: new Date('2026-11-01T17:00:00Z') }]);

    await POST(req({ personId: 2, arrivedAt: ARRIVED.toISOString(), departedAt: DEPARTED.toISOString() }));

    expect(tx.auditLog.create.mock.calls[0][0].data.newData).toMatchObject({
        type: 'staff_entry', significance: { score: 0, flagged: true }, overlapsVisitIds: [13],
    });
});

describe('the times it refuses', () => {
    const NOW = new Date('2026-11-01T18:00:00Z');
    const ahead = new Date(NOW.getTime() + 60_000).toISOString();
    beforeEach(() => { jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate'] }); });
    afterEach(() => { jest.useRealTimers(); });

    it.each([
        ['a missing arrival', undefined, undefined, 'Arrival time is required'],
        ['a missing departure ahead of a bad arrival', 'nope', undefined, 'Departure time is required.'],
        ['a bad arrival ahead of a bad departure', 'nope', 'nope', 'Invalid arrival time'],
        ['a bad departure', ARRIVED.toISOString(), 'nope', 'Invalid departure time'],
        ['an arrival a minute ahead', ahead, ahead, 'Arrival time cannot be in the future.'],
        ['a departure a minute ahead', ARRIVED.toISOString(), ahead, 'Departure time cannot be in the future.'],
    ])('refuses %s', async (_case, arrivedAt, departedAt, message) => {
        const res = await POST(req({ personId: 2, arrivedAt, departedAt }));

        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: message });
        expect(tx.visit.create).not.toHaveBeenCalled();
    });
});
