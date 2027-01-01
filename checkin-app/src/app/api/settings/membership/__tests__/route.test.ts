/**
 * @jest-environment node
 */
import { PUT } from '../route';
import { getServerSession } from 'next-auth/next';
import prisma from '@/lib/prisma';
import { variantSlotYears } from '@/lib/programYear';
import { APP_TIMEZONE, calendarDayIn } from '@/lib/time';
import { settleApplicationsAwaitingCheck } from '@/lib/membership/settleHouseholdBg';
import { refreshAllCheckGates } from '@/lib/membership/checkGate';
import { closeProgramStore, openProgramStore } from '@/lib/programs/storeSwitch';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/membership/settleHouseholdBg', () => ({ settleApplicationsAwaitingCheck: jest.fn() }));
jest.mock('@/lib/membership/checkGate', () => ({ refreshAllCheckGates: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/lib/programs/storeSwitch', () => ({ ...jest.requireActual('@/lib/programs/storeSwitch'), closeProgramStore: jest.fn(), openProgramStore: jest.fn() }));

const tx = {
    boardSettings: { findUnique: jest.fn(), upsert: jest.fn(), findUniqueOrThrow: jest.fn() },
    membershipYearVariant: { deleteMany: jest.fn(), createMany: jest.fn() },
    $executeRaw: jest.fn(),
    auditLog: { create: jest.fn() },
};
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        $transaction: jest.fn((fn: (t: unknown) => unknown) => fn(tx)),
        boardSettings: { findUnique: jest.fn() },
    },
}));

function asUser(user: { isSysadmin: boolean; isBoardMember: boolean }) {
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 7, ...user } });
}
const send = (body: unknown) =>
    PUT(new Request('http://localhost:4000/api/settings/membership', { method: 'PUT', body: JSON.stringify(body) }));
const put = (body: object) => send({ ...body, perYearVariantClient: true });

describe('PUT /api/settings/membership releaseLibrary', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        tx.boardSettings.findUniqueOrThrow.mockResolvedValue({ id: 1, releasedLibraries: ['catalog', 'expense'] });
        asUser({ isSysadmin: false, isBoardMember: true });
    });

    it('merges the delta into the stored list in one statement and audits the delta', async () => {
        const res = await put({ releaseLibrary: { library: 'expense', released: true } });
        expect(res.status).toBe(200);
        expect((await res.json()).settings.releasedLibraries).toEqual(['catalog', 'expense']);

        expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
        const [sql, ...values] = tx.$executeRaw.mock.calls[0];
        expect(sql.join('?')).toMatch(/UPDATE "BoardSettings" SET "releasedLibraries"/);
        expect(values).toEqual(expect.arrayContaining(['expense', true]));
        expect(tx.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ newData: { releaseLibrary: { library: 'expense', released: true } } }),
        }));
    });

    it('rejects a full-list write, bad keys, and non-board members', async () => {
        expect((await put({ releasedLibraries: ['catalog'] })).status).toBe(400);
        expect((await put({ releaseLibrary: { library: 'nope', released: true } })).status).toBe(400);
        expect((await put({ releaseLibrary: { library: 'catalog', released: 'yes' } })).status).toBe(400);
        asUser({ isSysadmin: true, isBoardMember: false });
        expect((await put({ releaseLibrary: { library: 'catalog', released: true } })).status).toBe(403);
        expect(tx.$executeRaw).not.toHaveBeenCalled();
    });
});

describe('PUT /api/settings/membership membershipYearVariants', () => {
    const boundary = new Date('2000-09-01T00:00:00.000Z');
    const [inProgress, coming] = variantSlotYears(boundary, calendarDayIn(new Date(), APP_TIMEZONE));
    const row = (over = {}) => ({ membershipYear: coming, shopifyVariantId: ' 222 ', productUrl: ' https://x/y ', ...over });

    beforeEach(() => {
        jest.clearAllMocks();
        tx.boardSettings.findUniqueOrThrow.mockResolvedValue({ id: 1 });
        tx.membershipYearVariant.createMany.mockReset();
        (prisma.boardSettings.findUnique as jest.Mock).mockResolvedValue({ orgMembershipYearBoundary: boundary });
        asUser({ isSysadmin: false, isBoardMember: true });
    });

    it('replaces by year, trimmed, and audits the write', async () => {
        expect((await put({ membershipYearVariants: [row()] })).status).toBe(200);
        const written = { membershipYear: coming, shopifyVariantId: '222', productUrl: 'https://x/y' };
        expect(tx.membershipYearVariant.deleteMany).toHaveBeenCalledWith({ where: { membershipYear: { in: [coming] } } });
        expect(tx.membershipYearVariant.createMany).toHaveBeenCalledWith({ data: [written] });
        expect(tx.auditLog.create.mock.calls[0][0].data.newData).toEqual({ membershipYearVariants: [written] });
    });

    it.each([
        ['non-numeric variant', [row({ shopifyVariantId: 'abc' })]],
        ['empty variant', [row({ shopifyVariantId: ' ' })]],
        ['year before the two slots', [row({ membershipYear: inProgress - 1 })]],
        ['year past the coming year', [row({ membershipYear: coming + 1 })]],
        ['null entry', [null]],
        ['not a list', 'nope'],
    ])('refuses %s', async (_name, membershipYearVariants) => {
        expect((await put({ membershipYearVariants })).status).toBe(400);
        expect(tx.membershipYearVariant.createMany).not.toHaveBeenCalled();
    });

    it('refuses a row while no boundary is set', async () => {
        (prisma.boardSettings.findUnique as jest.Mock).mockResolvedValue({ orgMembershipYearBoundary: null });
        expect((await put({ membershipYearVariants: [row()] })).status).toBe(400);
    });

    it('answers 409 when another year holds the variant', async () => {
        tx.membershipYearVariant.createMany.mockRejectedValue({ code: 'P2002' });
        expect((await put({ membershipYearVariants: [row()] })).status).toBe(409);
    });
});

describe('PUT /api/settings/membership client marker', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        asUser({ isSysadmin: false, isBoardMember: true });
    });

    it.each([
        ['absent', { standardMembershipFeeCents: 0, orgMembershipYearBoundary: null }],
        ['not true', { perYearVariantClient: 'yes', standardMembershipFeeCents: 0 }],
    ])('refuses a body with the marker %s and changes nothing', async (_name, body) => {
        const res = await send(body);
        expect(res.status).toBe(400);
        expect((await res.json()).error).toMatch(/reload/i);
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(tx.boardSettings.upsert).not.toHaveBeenCalled();
    });
});

describe('PUT /api/settings/membership programStore', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        asUser({ isSysadmin: false, isBoardMember: true });
    });

    it('closes the store for a board member and reports what it did', async () => {
        const closed = { zeroed: [{ programId: 3, name: 'Robotics', ok: true }], hidden: 1, unhidden: [] };
        jest.mocked(closeProgramStore).mockResolvedValue(closed);
        const res = await send({ programStore: 'close' });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ programStore: closed });
        expect(closeProgramStore).toHaveBeenCalledWith(7);
        expect(openProgramStore).not.toHaveBeenCalled();
    });

    it('reopens the store for a board member and reports what it did', async () => {
        const reopened = { recounted: [{ programId: 3, name: 'Robotics', ok: true }] };
        jest.mocked(openProgramStore).mockResolvedValue(reopened);
        const res = await send({ programStore: 'open' });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ programStore: reopened });
        expect(openProgramStore).toHaveBeenCalledWith(7);
        expect(closeProgramStore).not.toHaveBeenCalled();
    });

    it('answers 409 with what to fix first when the switch is refused', async () => {
        jest.mocked(closeProgramStore).mockResolvedValue({ refused: 'noReservedSeatItem', programs: ['Robotics'] });
        const res = await send({ programStore: 'close' });
        expect(res.status).toBe(409);
        expect((await res.json()).error).toMatch(/no reserved-seat item.*Robotics/);
    });

    it('refuses a sysadmin who is not on the Board, and any other value', async () => {
        expect((await send({ programStore: 'shut' })).status).toBe(400);
        asUser({ isSysadmin: true, isBoardMember: false });
        expect((await send({ programStore: 'close' })).status).toBe(403);
        expect((await send({ programStore: 'open' })).status).toBe(403);
        expect(closeProgramStore).not.toHaveBeenCalled();
        expect(openProgramStore).not.toHaveBeenCalled();
    });
});

describe('PUT /api/settings/membership orgMembershipYearBoundary', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        tx.boardSettings.findUniqueOrThrow.mockResolvedValue({ id: 1 });
        tx.membershipYearVariant.createMany.mockReset();
        asUser({ isSysadmin: false, isBoardMember: true });
    });

    it.each(['not-a-date', '2026-02-31', '2026-02-31T00:00:00.000Z'])('refuses %s and changes nothing', async (orgMembershipYearBoundary) => {
        const res = await put({ orgMembershipYearBoundary });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toMatch(/orgMembershipYearBoundary/);
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it.each([
        ['a day', '2026-09-01', new Date('2026-09-01T00:00:00.000Z')],
        ['the ISO value the GET returns', '2026-09-01T00:00:00.000Z', new Date('2026-09-01T00:00:00.000Z')],
        ['null', null, null],
        ['an empty value', '', null],
    ])('stores %s', async (_name, orgMembershipYearBoundary, stored) => {
        expect((await put({ orgMembershipYearBoundary })).status).toBe(200);
        expect(tx.boardSettings.upsert).toHaveBeenCalledWith(expect.objectContaining({ update: { orgMembershipYearBoundary: stored } }));
    });
});

describe('PUT /api/settings/membership check yardstick', () => {
    const boundary = new Date('2000-09-01T00:00:00.000Z');

    beforeEach(() => {
        jest.clearAllMocks();
        tx.boardSettings.findUnique.mockResolvedValue({ bgRecheckMonths: 0, orgMembershipYearBoundary: boundary });
        tx.membershipYearVariant.createMany.mockReset();
        asUser({ isSysadmin: false, isBoardMember: true });
    });

    it('settles every waiting application when the recheck window changes', async () => {
        tx.boardSettings.findUniqueOrThrow.mockResolvedValue({ id: 1, bgRecheckMonths: 27, orgMembershipYearBoundary: boundary });
        expect((await put({ bgRecheckMonths: 27 })).status).toBe(200);
        expect(settleApplicationsAwaitingCheck).toHaveBeenCalledWith('a Board settings change');
        expect(jest.mocked(refreshAllCheckGates).mock.invocationCallOrder[0]).toBeLessThan(jest.mocked(settleApplicationsAwaitingCheck).mock.invocationCallOrder[0]);
    });

    it('settles every waiting application when the year boundary changes', async () => {
        const moved = new Date('2000-08-01T00:00:00.000Z');
        tx.boardSettings.findUniqueOrThrow.mockResolvedValue({ id: 1, bgRecheckMonths: 0, orgMembershipYearBoundary: moved });
        expect((await put({ orgMembershipYearBoundary: moved.toISOString() })).status).toBe(200);
        expect(settleApplicationsAwaitingCheck).toHaveBeenCalledTimes(1);
    });

    it('settles nothing when a save leaves both as they were', async () => {
        tx.boardSettings.findUnique.mockResolvedValue({ bgRecheckMonths: 27, orgMembershipYearBoundary: boundary });
        tx.boardSettings.findUniqueOrThrow.mockResolvedValue({ id: 1, bgRecheckMonths: 27, orgMembershipYearBoundary: new Date(boundary) });
        expect((await put({ bgRecheckMonths: 27, standardMembershipFeeCents: 5000 })).status).toBe(200);
        expect(settleApplicationsAwaitingCheck).not.toHaveBeenCalled();
        expect(refreshAllCheckGates).not.toHaveBeenCalled();
    });
});

describe('PUT /api/settings/membership bgRecheckMonths', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        tx.boardSettings.findUniqueOrThrow.mockResolvedValue({ id: 1 });
        tx.membershipYearVariant.createMany.mockReset();
        asUser({ isSysadmin: false, isBoardMember: true });
    });

    it.each(['abc', '', '-12', '0', '1.5', '36abc', -12, 0, 1.5, null])('refuses %j and saves nothing, not even the fee sent with it', async (bgRecheckMonths) => {
        const res = await put({ bgRecheckMonths, standardMembershipFeeCents: 5000 });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe('Enter a whole number of months above 0.');
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('stores 36', async () => {
        expect((await put({ bgRecheckMonths: 36 })).status).toBe(200);
        expect(tx.boardSettings.upsert).toHaveBeenCalledWith(expect.objectContaining({ update: { bgRecheckMonths: 36 } }));
    });
});
