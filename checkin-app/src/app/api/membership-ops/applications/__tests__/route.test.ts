/**
 * @jest-environment node
 *
 * What GET /api/membership-ops/applications tells the page about who recorded a signature.
 */
import type { NextRequest } from 'next/server';
import { getServerSession } from 'next-auth/next';
import prisma from '@/lib/prisma';
import { GET } from '../route';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/auth-options', () => ({ authOptions: {} }));
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        orgMembershipProcess: { findMany: jest.fn() },
        orgMembership: { findMany: jest.fn().mockResolvedValue([]) },
    },
}));

const signedRow = (id: number, signatureSource: string | null) => ({
    id, kind: 'INITIAL', status: 'PENDING_PAYMENT', contractSignedAt: new Date('2026-01-02T00:00:00.000Z'), signatureSource, orgMembership: null,
});

it('tells the Board which signatures it recorded by hand, without the stored source', async () => {
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 1, isBoardMember: true } });
    (prisma.orgMembershipProcess.findMany as jest.Mock).mockResolvedValue([
        signedRow(1, 'BOARD_RECORDED'), signedRow(2, 'ZOHO'), signedRow(3, 'GRANDFATHERED'), signedRow(4, null),
    ]);

    const res = await GET(new Request('http://localhost:4000/api/membership-ops/applications') as unknown as NextRequest);

    expect(res.status).toBe(200);
    const { processes } = await res.json();
    expect(processes.map((p: { id: number; boardRecordedSignature: boolean }) => [p.id, p.boardRecordedSignature])).toEqual([
        [1, true], [2, false], [3, false], [4, false],
    ]);
    for (const row of processes) expect(row).not.toHaveProperty('signatureSource');
});
