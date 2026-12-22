/**
 * @jest-environment node
 */
/**
 * GET /api/facility/visits through the real handler(): the query selects only
 * the visit columns, person fields and event name the visit log shows, plus the closer's
 * name on the closed-out list, and the remover on the removed list.
 */
import type { NextRequest } from 'next/server';
import { getServerSession } from 'next-auth/next';
import { correctCloseTime } from '@/lib/attendance/close';
import { lockFacility } from '@/lib/facilityLock';
import { Prisma } from '@/generated/prisma/client';
import { DELETE, GET, PATCH } from '../route';

jest.mock('@/lib/supervisionHistory', () => ({ correctionSpan: () => null, twoDeepProbe: async () => ({ after: async () => ({}) }) }));
jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/facilityLock', () => ({ lockFacility: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/lib/attendance/close', () => ({ correctCloseTime: jest.fn().mockResolvedValue(undefined) }));

const findMany = jest.fn();
const findPeople = jest.fn();
const findVisit = jest.fn();
const updateVisit = jest.fn();
const personLock = jest.fn();
const findClose = jest.fn();
const audit = jest.fn();
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        visit: { findMany: (...a: unknown[]) => findMany(...a), findUnique: (...a: unknown[]) => findVisit(...a) },
        person: { findMany: (...a: unknown[]) => findPeople(...a) },
        $transaction: (fn: (t: unknown) => unknown) => fn({
            $executeRaw: (...a: unknown[]) => personLock(...a),
            visit: {
                findUnique: (...a: unknown[]) => findVisit(...a),
                findMany: (...a: unknown[]) => findMany(...a),
                update: (...a: unknown[]) => updateVisit(...a),
            },
            facilityClose: { findFirst: (...a: unknown[]) => findClose(...a) },
            auditLog: { create: (...a: unknown[]) => audit(...a) },
        }),
    },
}));

const req = (query = '') => new Request(`http://localhost/api/facility/visits${query}`) as unknown as NextRequest;

const VISIT_COLUMNS = ['arrivedAt', 'arrivedVia', 'departedAt', 'departedVia', 'event', 'facilityCloseId', 'id', 'person', 'personId'];

beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(getServerSession).mockResolvedValue({ user: { id: 5, isSysadmin: true } });
    findMany.mockResolvedValue([]);
    findPeople.mockResolvedValue([]);
});

it('selects only the columns the visit log shows', async () => {
    expect((await GET(req())).status).toBe(200);

    const args = findMany.mock.calls[0][0];
    expect(args).not.toHaveProperty('include');
    expect(Object.keys(args.select).sort()).toEqual(VISIT_COLUMNS);
    expect(args.select.person).toEqual({ select: { email: true, name: true } });
    expect(args.select.event).toEqual({ select: { name: true } });
});

it('adds the closer name on the closed-out list', async () => {
    expect((await GET(req('?closedOut=true'))).status).toBe(200);

    const { select } = findMany.mock.calls[0][0];
    expect(Object.keys(select).sort()).toEqual([...VISIT_COLUMNS, 'facilityClose'].sort());
    expect(select.facilityClose).toEqual({ select: { closedBy: { select: { name: true } } } });
});

it('lists removed visits with when and by whom, and names each remover once', async () => {
    const deletedAt = new Date('2026-11-01T12:00:00Z');
    findMany.mockResolvedValue([
        { id: 1, personId: 2, deletedAt, deletedById: 9 },
        { id: 3, personId: 4, deletedAt, deletedById: 9 },
        { id: 5, personId: 4, deletedAt, deletedById: null },
    ]);
    findPeople.mockResolvedValue([{ id: 9, name: 'Bo Board' }]);

    const res = await GET(req('?removed=true'));

    expect(res.status).toBe(200);
    const args = findMany.mock.calls[0][0];
    expect(args.where).toEqual({ deletedAt: { not: null } });
    expect(Object.keys(args.select).sort()).toEqual([...VISIT_COLUMNS, 'deletedAt', 'deletedById'].sort());
    expect(findPeople).toHaveBeenCalledWith({ where: { id: { in: [9] } }, select: { id: true, name: true } });
    const body = await res.json();
    expect(body.visits.Person).toEqual([{ id: 9, name: 'Bo Board' }]);
    expect(body.visits.Visit[0]).toMatchObject({ id: 1, deletedById: 9, deletedAt: deletedAt.toISOString() });
});

describe('PATCH', () => {
    const stored = { id: 4, personId: 2, deletedAt: null, arrivedAt: new Date('2026-11-01T14:00:00Z'), departedAt: new Date('2026-11-01T16:00:00Z') };
    const patch = (departedAt: string) => PATCH(new Request('http://localhost/api/facility/visits', {
        method: 'PATCH',
        body: JSON.stringify({ visitId: 4, departedAt }),
    }) as unknown as NextRequest);

    it.each([
        ['a departure before the arrival', '2026-11-01T13:00:00Z', 'Departure time must be after arrival time'],
        ['a visit longer than 24 hours', '2026-11-02T14:00:01Z', 'A visit cannot be longer than 24 hours.'],
    ])('refuses %s with a 400 and changes nothing', async (_case, departedAt, message) => {
        findVisit.mockResolvedValue(stored);

        const res = await patch(departedAt);

        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: message });
        expect(updateVisit).not.toHaveBeenCalled();
    });

    it('takes the facility lock after the person lock and before writing the closer\'s visit', async () => {
        jest.mocked(getServerSession).mockResolvedValue({ user: { id: 5, isBoardMember: true } });
        findVisit.mockResolvedValue(stored);
        updateVisit.mockImplementation(async (args: { data: Record<string, unknown> }) => ({ ...stored, ...args.data }));
        const close = { id: 3, closedAt: stored.departedAt, closedById: 2 };
        findClose.mockResolvedValue(close);

        expect((await patch('2026-11-01T15:00:00Z')).status).toBe(200);

        const [person] = personLock.mock.invocationCallOrder;
        const [facility] = jest.mocked(lockFacility).mock.invocationCallOrder;
        const [visitWrite] = updateVisit.mock.invocationCallOrder;
        expect(person).toBeLessThan(facility);
        expect(facility).toBeLessThan(visitWrite);
        expect(correctCloseTime).toHaveBeenCalledWith(expect.anything(), close, 5, new Date('2026-11-01T15:00:00Z'));
    });

    it.each([
        ['earlier', '2026-11-01T15:00:00Z'],
        ['later', '2026-11-01T17:00:00Z'],
    ])('a sysadmin off the board moving the closer\'s departure %s leaves the close and its departures alone', async (_direction, departedAt) => {
        findVisit.mockResolvedValue(stored);
        updateVisit.mockImplementation(async (args: { data: Record<string, unknown> }) => ({ ...stored, ...args.data }));
        findClose.mockResolvedValue({ id: 3, closedAt: stored.departedAt, closedById: 2 });

        expect((await patch(departedAt)).status).toBe(200);

        expect(updateVisit).toHaveBeenCalledTimes(1);
        expect(updateVisit).toHaveBeenCalledWith(expect.objectContaining({
            where: { id: 4 },
            data: { departedAt: new Date(departedAt), departedVia: 'TYPED' },
        }));
        expect(correctCloseTime).not.toHaveBeenCalled();
    });

    it('an edit of a visit that closed nothing takes no facility lock', async () => {
        jest.mocked(getServerSession).mockResolvedValue({ user: { id: 5, isBoardMember: true } });
        findVisit.mockResolvedValue(stored);
        updateVisit.mockImplementation(async (args: { data: Record<string, unknown> }) => ({ ...stored, ...args.data }));
        findClose.mockResolvedValue(null);

        expect((await patch('2026-11-01T15:00:00Z')).status).toBe(200);

        expect(findClose).toHaveBeenCalled();
        expect(lockFacility).not.toHaveBeenCalled();
        expect(correctCloseTime).not.toHaveBeenCalled();
    });

    it('an arrival-only edit never looks for a close', async () => {
        jest.mocked(getServerSession).mockResolvedValue({ user: { id: 5, isBoardMember: true } });
        findVisit.mockResolvedValue(stored);
        updateVisit.mockImplementation(async (args: { data: Record<string, unknown> }) => ({ ...stored, ...args.data }));

        const res = await PATCH(new Request('http://localhost/api/facility/visits', {
            method: 'PATCH',
            body: JSON.stringify({ visitId: 4, arrivedAt: '2026-11-01T14:30:00Z' }),
        }) as unknown as NextRequest);

        expect(res.status).toBe(200);
        expect(findClose).not.toHaveBeenCalled();
        expect(lockFacility).not.toHaveBeenCalled();
        expect(correctCloseTime).not.toHaveBeenCalled();
    });

    describe('force-close fields', () => {
        const FORCE_CLOSE = ['forceCloseToken', 'forceCloseWarnedAt', 'forceCloseActorId'];
        const row = {
            ...stored, arrivedVia: 'SCAN', departedVia: 'SCAN', arrivedLive: true, associatedEventId: null,
            deletedById: null, supervisionWarnedAt: null, facilityCloseId: null,
            forceCloseToken: 'stale-token', forceCloseWarnedAt: new Date('2026-11-01T15:30:00Z'), forceCloseActorId: 7,
        };
        const pick = (r: Record<string, unknown>, select: Record<string, boolean>) =>
            Object.fromEntries(Object.keys(select).map((k) => [k, r[k]]));

        beforeEach(() => {
            findVisit.mockImplementation(async (args: { select?: Record<string, boolean> }) => (args.select ? pick(row, args.select) : row));
            updateVisit.mockImplementation(async (args: { data: Record<string, unknown>; select?: Record<string, boolean> }) =>
                (args.select ? pick({ ...row, ...args.data }, args.select) : { ...row, ...args.data }));
            findClose.mockResolvedValue(null);
        });

        it('selects every Visit column but the force-close ones', async () => {
            expect((await patch('2026-11-01T15:00:00Z')).status).toBe(200);

            const expected = Object.keys(Prisma.VisitScalarFieldEnum).filter((k) => !FORCE_CLOSE.includes(k)).sort();
            expect(Object.keys(updateVisit.mock.calls[0][0].select).sort()).toEqual(expected);
        });

        it('never returns or audits them, and still returns the corrected visit', async () => {
            const res = await patch('2026-11-01T15:00:00Z');

            expect(res.status).toBe(200);
            const { visit } = await res.json();
            expect(visit).toMatchObject({ id: 4, departedAt: '2026-11-01T15:00:00.000Z', departedVia: 'TYPED' });
            const { oldData, newData } = audit.mock.calls[0][0].data;
            expect(oldData).toMatchObject({ id: 4, departedAt: '2026-11-01T16:00:00.000Z' });
            expect(newData).toMatchObject({ id: 4, type: 'staff_correction' });
            for (const shape of [visit, oldData, newData]) {
                for (const field of FORCE_CLOSE) expect(shape).not.toHaveProperty(field);
            }
            expect(JSON.stringify([visit, oldData, newData])).not.toContain('stale-token');
        });

        it('DELETE audits the visit without them', async () => {
            const res = await DELETE(new Request('http://localhost/api/facility/visits', {
                method: 'DELETE',
                body: JSON.stringify({ visitId: 4 }),
            }) as unknown as NextRequest);

            expect(res.status).toBe(200);
            const { oldData, newData } = audit.mock.calls[0][0].data;
            expect(oldData).toMatchObject({ id: 4, departedAt: '2026-11-01T16:00:00.000Z' });
            for (const shape of [oldData, newData]) {
                for (const field of FORCE_CLOSE) expect(shape).not.toHaveProperty(field);
            }
            expect(JSON.stringify([oldData, newData])).not.toContain('stale-token');
        });
    });
});

it('the live list answers a bare array and never reads removers', async () => {
    findMany.mockResolvedValue([{ id: 1, personId: 2 }]);

    const body = await (await GET(req())).json();

    expect(body.visits).toEqual([{ id: 1, personId: 2 }]);
    expect(findMany.mock.calls[0][0].where).toEqual({ deletedAt: null });
    expect(findPeople).not.toHaveBeenCalled();
});
