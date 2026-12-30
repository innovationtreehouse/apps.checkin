/**
 * @jest-environment node
 *
 * The Volunteer Family mark can't be set on a household denied membership between the
 * confirm's first read and its write.
 */
import type { NextRequest } from 'next/server';
import { getServerSession } from 'next-auth/next';
import prisma from '@/lib/prisma';
import { POST } from '@/app/api/settings/membership/volunteer-designations/route';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/auth-options', () => ({ authOptions: {} }));
jest.mock('@/lib/membership/selfGrantGuard', () => ({ refuseSelfGrant: jest.fn().mockResolvedValue(false), SELF_GRANT_REFUSAL_MESSAGE: 'refused' }));

const membership = { findUnique: jest.fn(), findUniqueOrThrow: jest.fn(), update: jest.fn(), updateMany: jest.fn() };
const tx = { $queryRaw: jest.fn(), orgMembership: membership, auditLog: { create: jest.fn() } };
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        person: { findMany: jest.fn() },
        volunteerDesignation: { findMany: jest.fn() },
        $transaction: jest.fn((fn: (t: unknown) => unknown) => fn(tx)),
    },
}));

/** The first read finds the household not denied; inside the transaction its membership is `statusNow`. */
async function confirmWhen(statusNow: string) {
    (prisma.person.findMany as jest.Mock).mockResolvedValue([{
        name: 'Pat Example', email: 'pat@example.com', _count: { accounts: 1 },
        household: { id: 20, name: 'Example Household', orgMembership: { id: 30, status: 'ACTIVE', isVolunteerFamily: false } },
    }]);
    const row = { id: 30, status: statusNow, isVolunteerFamily: false };
    tx.$queryRaw.mockResolvedValue([row]);
    membership.findUnique.mockResolvedValue(row);
    membership.findUniqueOrThrow.mockResolvedValue(row);
    membership.updateMany.mockResolvedValue({ count: statusNow === 'DENIED' ? 0 : 1 });
    return POST(new Request('http://localhost/api/settings/membership/volunteer-designations', {
        method: 'POST',
        body: JSON.stringify({ email: 'pat@example.com', confirmHouseholdId: 20 }),
    }) as unknown as NextRequest);
}

beforeEach(() => {
    jest.clearAllMocks();
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 7, isBoardMember: true } });
});

it('control: a household still in good standing gets the mark', async () => {
    expect((await confirmWhen('ACTIVE')).status).toBe(200);
});

it('a household denied meanwhile is refused, and its mark stays as it was', async () => {
    const res = await confirmWhen('DENIED');
    expect(membership.update).not.toHaveBeenCalled();
    expect(res.status).toBe(409);
});
