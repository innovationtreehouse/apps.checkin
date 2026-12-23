/**
 * @jest-environment node
 *
 * Cancelling a session that has started and has attendance is for the Board or a
 * sysadmin only; the program's leader still cancels unattended or future sessions.
 */

import prisma from '@/lib/prisma';
import { editEventTime, type EventEditContext } from '@/lib/programs/events';

const tx = {
    $queryRaw: jest.fn(),
    visit: { findMany: jest.fn(), updateMany: jest.fn() },
    rSVP: { deleteMany: jest.fn() },
    event: { deleteMany: jest.fn() },
    auditLog: { create: jest.fn(), createMany: jest.fn() },
};

jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        event: { findMany: jest.fn() },
        $transaction: jest.fn(),
    },
}));

jest.mock('@/lib/getFullAttendance', () => ({ invalidateAttendanceCache: jest.fn() }));
jest.mock('@/lib/appSettings', () => ({ resolveDisplayTimezone: jest.fn().mockResolvedValue('UTC') }));

const DAY = 24 * 60 * 60 * 1000;
const sessionAt = (id: number, offsetMs: number) => ({
    id,
    programId: 3,
    name: 'Robotics',
    startAt: new Date(Date.now() + offsetMs),
    endAt: new Date(Date.now() + offsetMs + 2 * 3600_000),
    recurringGroupId: 'g1',
});
const PAST = sessionAt(5, -7 * DAY);
const FUTURE = sessionAt(6, 7 * DAY);

type Role = 'lead' | 'board' | 'sysadmin';

const ctxFor = (event: typeof PAST, role: Role) => ({
    event,
    actorId: 1,
    isSysAdminOrBoard: role !== 'lead',
    isLeadMentor: role === 'lead',
    isCoreVolunteer: false,
}) as unknown as EventEditContext;

const visitTo = (eventId: number, deletedAt: Date | null = null) => ({
    id: 100 + eventId, personId: 2, associatedEventId: eventId, deletedAt,
    arrivedAt: null, departedAt: null, arrivedVia: null, departedVia: null,
});

const cancel = (event: typeof PAST, role: Role, applyToFuture = false) =>
    editEventTime(ctxFor(event, role), { action: 'cancel', applyToFuture });

beforeEach(() => {
    jest.clearAllMocks();
    tx.visit.findMany.mockResolvedValue([]);
    (prisma.$transaction as jest.Mock).mockImplementation((fn: (t: typeof tx) => Promise<unknown>) => fn(tx));
    (prisma.event.findMany as jest.Mock).mockResolvedValue([PAST, FUTURE]);
});

it('refuses the lead mentor a past session with attendance', async () => {
    tx.visit.findMany.mockResolvedValue([visitTo(PAST.id)]);
    expect(await cancel(PAST, 'lead')).toEqual({
        ok: false,
        refusal: 'forbidden',
        message: 'This session has attendance; only the Board or a sysadmin can cancel it.',
    });
    expect(tx.event.deleteMany).not.toHaveBeenCalled();
    expect(tx.visit.updateMany).not.toHaveBeenCalled();
});

it('refuses the lead mentor a whole series when one of its sessions has attendance', async () => {
    tx.visit.findMany.mockResolvedValue([visitTo(PAST.id)]);
    const result = await cancel(PAST, 'lead', true);
    expect(result).toMatchObject({ ok: false, refusal: 'forbidden' });
    expect(!result.ok && result.message).toMatch(/session has attendance; only the Board or a sysadmin can cancel it\. Nothing in the series was cancelled\./);
    expect(tx.event.deleteMany).not.toHaveBeenCalled();
});

it.each<Role>(['board', 'sysadmin'])('lets the %s cancel a past session with attendance', async role => {
    tx.visit.findMany.mockResolvedValue([visitTo(PAST.id)]);
    expect(await cancel(PAST, role)).toEqual({ ok: true, value: {} });
    expect(tx.event.deleteMany).toHaveBeenCalledWith({ where: { id: { in: [PAST.id] } } });
});

it('lets the lead mentor cancel a past session with no attendance', async () => {
    tx.visit.findMany.mockResolvedValue([visitTo(PAST.id, new Date())]);
    expect(await cancel(PAST, 'lead')).toEqual({ ok: true, value: {} });
    expect(tx.event.deleteMany).toHaveBeenCalledWith({ where: { id: { in: [PAST.id] } } });
});

it('lets the lead mentor cancel a future session', async () => {
    tx.visit.findMany.mockResolvedValue([visitTo(FUTURE.id)]);
    expect(await cancel(FUTURE, 'lead')).toEqual({ ok: true, value: {} });
    expect(tx.event.deleteMany).toHaveBeenCalledWith({ where: { id: { in: [FUTURE.id] } } });
});

it.each(['cancel', 'editTime'] as const)('refuses a core volunteer the %s action', async action => {
    const ctx = { ...ctxFor(FUTURE, 'lead'), isLeadMentor: false, isCoreVolunteer: true };
    expect(await editEventTime(ctx, { action, startAt: new Date(Date.now() + DAY).toISOString() })).toMatchObject({ ok: false, refusal: 'forbidden' });
    expect(prisma.$transaction).not.toHaveBeenCalled();
});
