/**
 * @jest-environment node
 */
import { getServerSession } from 'next-auth/next';
import type { NextRequest as NextRequestType } from 'next/server';
import { setRoleFlag } from '@/lib/roles';
import { notifyRoleChanges } from '@/lib/notifications';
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
jest.mock('@/lib/notifications', () => ({ notifyRoleChanges: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/lib/membership/positionCheck', () => ({
    gatePositionCheck: jest.fn().mockResolvedValue(null),
    emailAfterAssignment: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('@/lib/membership/keyVolunteer', () => ({ recallSigningRequests: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/lib/getFullAttendance', () => ({ invalidateAttendanceCache: jest.fn() }));
jest.mock('@/lib/appSettings', () => ({ ...jest.requireActual('@/lib/appSettings'), orgToday: jest.fn().mockResolvedValue(new Date('2026-12-19')) }));

const { NextRequest } = jest.requireActual<{ NextRequest: typeof NextRequestType }>('next/server');
const mockSetRoleFlag = setRoleFlag as jest.Mock;
const mockNotify = notifyRoleChanges as jest.Mock;

const patch = (body: Record<string, unknown>) =>
    PATCH(new NextRequest('http://localhost/api/roles', { method: 'PATCH', body: JSON.stringify(body) }), { params: Promise.resolve({}) });

beforeEach(() => {
    jest.clearAllMocks();
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 7, isBoardMember: true } });
    mockTx.person.findUnique.mockResolvedValue({ id: 20, email: 'p@example.org', name: 'Pat', canAccessStaging: false });
    mockTx.personRole.findMany.mockResolvedValue([]);
});

const written = (changed: boolean, on: boolean) => ({ changed, before: changed ? !on : on, after: on, recallRequestIds: [] });

describe('PATCH /api/roles role-change emails', () => {
    it('emails the person a role was granted to', async () => {
        mockSetRoleFlag.mockResolvedValue(written(true, true));
        const res = await patch({ targetUserId: 20, isKeyholder: true });
        expect(res.status).toBe(200);
        expect(mockNotify).toHaveBeenCalledWith([{ personId: 20, flag: 'isKeyholder', on: true }]);
    });

    it('emails the person a role was revoked from', async () => {
        mockSetRoleFlag.mockResolvedValue(written(true, false));
        const res = await patch({ targetUserId: 20, isFinance: false });
        expect(res.status).toBe(200);
        expect(mockNotify).toHaveBeenCalledWith([{ personId: 20, flag: 'isFinance', on: false }]);
    });

    it('emails nobody for a save that changes no flag', async () => {
        mockSetRoleFlag.mockResolvedValue(written(false, true));
        const res = await patch({ targetUserId: 20, isKeyholder: true, isOperations: true });
        expect(res.status).toBe(200);
        expect(mockNotify).toHaveBeenCalledWith([]);
    });

    it('emails only the flags a mixed save changed', async () => {
        mockSetRoleFlag.mockImplementation((_tx, _id, flag: string, on: boolean) => Promise.resolve(written(flag === 'isOperations', on)));
        await patch({ targetUserId: 20, isKeyholder: true, isOperations: true });
        expect(mockNotify).toHaveBeenCalledWith([{ personId: 20, flag: 'isOperations', on: true }]);
    });

    it('emails nobody when the write is refused', async () => {
        mockSetRoleFlag.mockRejectedValue(new (jest.requireActual('@/lib/roles').LastBoardMemberError)());
        const res = await patch({ targetUserId: 20, isBoardMember: false });
        expect(res.status).toBe(409);
        expect(mockNotify).not.toHaveBeenCalled();
    });
});
