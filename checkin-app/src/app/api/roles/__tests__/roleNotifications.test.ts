/**
 * @jest-environment node
 */
import { getServerSession } from 'next-auth/next';
import type { NextRequest as NextRequestType } from 'next/server';
import { setRoleFlag } from '@/lib/roles';
import prisma from '@/lib/prisma';
import { enqueueRoleChanges } from '@/lib/changeNotices';
import { deliverOutbox } from '@/lib/emailOutbox';
import { PATCH } from '../route';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
const mockTx = {
    person: { findUnique: jest.fn() },
    personRole: { findMany: jest.fn() },
};
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: { $transaction: jest.fn((fn: (tx: unknown) => unknown) => fn(mockTx)) },
}));
jest.mock('@/lib/roles', () => ({ ...jest.requireActual('@/lib/roles'), setRoleFlag: jest.fn() }));
jest.mock('@/lib/changeNotices', () => ({ enqueueRoleChanges: jest.fn(async (_tx: unknown, changes: unknown[]) => changes.map((_c, i) => 100 + i)) }));
jest.mock('@/lib/emailOutbox', () => ({ deliverOutbox: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/lib/membership/positionCheck', () => ({
    gatePositionCheck: jest.fn().mockResolvedValue(null),
    emailAfterAssignment: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('@/lib/membership/keyVolunteer', () => ({ recallSigningRequests: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/lib/getFullAttendance', () => ({ invalidateAttendanceCache: jest.fn() }));
jest.mock('@/lib/appSettings', () => ({ ...jest.requireActual('@/lib/appSettings'), orgToday: jest.fn().mockResolvedValue(new Date('2026-12-19')) }));

const { NextRequest } = jest.requireActual<{ NextRequest: typeof NextRequestType }>('next/server');
const mockSetRoleFlag = setRoleFlag as jest.Mock;
const mockEnqueue = enqueueRoleChanges as jest.Mock;
const mockDeliver = deliverOutbox as jest.Mock;

const patch = (body: Record<string, unknown>) =>
    PATCH(new NextRequest('http://localhost/api/roles', { method: 'PATCH', body: JSON.stringify(body) }), { params: Promise.resolve({}) });

beforeEach(() => {
    jest.clearAllMocks();
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 7, isBoardMember: true } });
    mockTx.person.findUnique.mockResolvedValue({ id: 20, email: 'p@example.org', name: 'Pat', canAccessStaging: false });
    mockTx.personRole.findMany.mockResolvedValue([]);
});

const written = (changed: boolean, on: boolean, auditId = 55) => ({ changed, before: changed ? !on : on, after: on, recallRequestIds: [], auditId: changed ? auditId : null });

describe('PATCH /api/roles role-change emails', () => {
    it('emails the person a role was granted to', async () => {
        mockSetRoleFlag.mockResolvedValue(written(true, true));
        const res = await patch({ targetUserId: 20, isKeyholder: true });
        expect(res.status).toBe(200);
        expect(mockEnqueue).toHaveBeenCalledWith(mockTx, [{ personId: 20, flag: 'isKeyholder', on: true, changeId: 55 }]);
        expect(mockDeliver).toHaveBeenCalledWith([100]);
    });

    it('emails the person a role was revoked from', async () => {
        mockSetRoleFlag.mockResolvedValue(written(true, false));
        const res = await patch({ targetUserId: 20, isFinance: false });
        expect(res.status).toBe(200);
        expect(mockEnqueue).toHaveBeenCalledWith(mockTx, [{ personId: 20, flag: 'isFinance', on: false, changeId: 55 }]);
    });

    it('emails nobody for a save that changes no flag', async () => {
        mockSetRoleFlag.mockResolvedValue(written(false, true));
        const res = await patch({ targetUserId: 20, isKeyholder: true, isOperations: true });
        expect(res.status).toBe(200);
        expect(mockEnqueue).toHaveBeenCalledWith(mockTx, []);
        expect(mockDeliver).toHaveBeenCalledWith([]);
    });

    it('emails only the flags a mixed save changed', async () => {
        mockSetRoleFlag.mockImplementation((_tx, _id, flag: string, on: boolean) => Promise.resolve(written(flag === 'isOperations', on)));
        await patch({ targetUserId: 20, isKeyholder: true, isOperations: true });
        expect(mockEnqueue).toHaveBeenCalledWith(mockTx, [{ personId: 20, flag: 'isOperations', on: true, changeId: 55 }]);
    });

    it('emails nobody when the write is refused', async () => {
        mockSetRoleFlag.mockRejectedValue(new (jest.requireActual('@/lib/roles').LastBoardMemberError)());
        const res = await patch({ targetUserId: 20, isBoardMember: false });
        expect(res.status).toBe(409);
        expect(mockEnqueue).not.toHaveBeenCalled();
        expect(mockDeliver).not.toHaveBeenCalled();
    });

    it('sends nothing when the change rolls back after the email is written', async () => {
        jest.spyOn(console, "error").mockImplementation(() => {});
        mockSetRoleFlag.mockResolvedValue(written(true, true));
        (prisma.$transaction as jest.Mock).mockImplementationOnce(async (fn: (tx: unknown) => unknown) => {
            await fn(mockTx);
            throw new Error('commit failed');
        });
        await expect(patch({ targetUserId: 20, isKeyholder: true })).resolves.toHaveProperty('status', 500);
        expect(mockEnqueue).toHaveBeenCalledWith(mockTx, [{ personId: 20, flag: 'isKeyholder', on: true, changeId: 55 }]);
        expect(mockDeliver).not.toHaveBeenCalled();
    });
});
