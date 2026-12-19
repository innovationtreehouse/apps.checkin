/**
 * @jest-environment node
 */
import { getServerSession } from 'next-auth/next';
import type { NextRequest as NextRequestType } from 'next/server';
import { setRoleFlag } from '@/lib/roles';
import { logIntegrationError } from '@/lib/logger';
import { PATCH } from '../route';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
const mockTx = {
    person: { findUnique: jest.fn() },
    personRole: { findMany: jest.fn() },
};
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        $transaction: jest.fn((fn: (tx: unknown) => unknown) => fn(mockTx)),
        person: { findUnique: jest.fn().mockResolvedValue({ email: 'pat@example.org', name: 'Pat' }), findFirst: jest.fn().mockResolvedValue(null) },
        emailTemplate: { findUnique: jest.fn().mockResolvedValue(null) },
    },
}));
jest.mock('@/lib/roles', () => ({ ...jest.requireActual('@/lib/roles'), setRoleFlag: jest.fn() }));
jest.mock('@/lib/config', () => {
    const actual = jest.requireActual('@/lib/config');
    return { ...actual, config: { ...actual.config, devToolsActive: () => false } };
});
jest.mock('@/lib/emailIdentity', () => ({ getEmailSenderIdentity: jest.fn().mockResolvedValue({ from: null }) }));
jest.mock('@/lib/logger', () => ({ ...jest.requireActual('@/lib/logger'), logIntegrationError: jest.fn() }));
jest.mock('@/lib/membership/positionCheck', () => ({
    gatePositionCheck: jest.fn().mockResolvedValue(null),
    emailAfterAssignment: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('@/lib/membership/keyVolunteer', () => ({ recallSigningRequests: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/lib/getFullAttendance', () => ({ invalidateAttendanceCache: jest.fn() }));
jest.mock('@/lib/appSettings', () => ({ ...jest.requireActual('@/lib/appSettings'), orgToday: jest.fn().mockResolvedValue(new Date('2026-12-19')) }));

const { NextRequest } = jest.requireActual<{ NextRequest: typeof NextRequestType }>('next/server');

it('lists a failed role email on Link Status and keeps the granted role', async () => {
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 7, isBoardMember: true } });
    mockTx.person.findUnique.mockResolvedValue({ id: 20, email: 'pat@example.org', name: 'Pat', canAccessStaging: false });
    mockTx.personRole.findMany.mockResolvedValue([{ role: 'KEYHOLDER' }]);
    (setRoleFlag as jest.Mock).mockResolvedValue({ changed: true, before: false, after: true, recallRequestIds: [] });
    jest.spyOn(console, 'log').mockImplementation(() => undefined);

    const res = await PATCH(new NextRequest('http://localhost/api/roles', { method: 'PATCH', body: JSON.stringify({ targetUserId: 20, isKeyholder: true }) }), { params: Promise.resolve({}) });

    expect(res.status).toBe(200);
    expect((await res.json()).user.isKeyholder).toBe(true);
    expect(logIntegrationError).toHaveBeenCalledWith('email', expect.any(String), expect.objectContaining({ subject: 'You now hold Keyholder' }));
});
