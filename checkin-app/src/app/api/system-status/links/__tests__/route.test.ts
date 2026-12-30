/**
 * @jest-environment node
 */
/** The prisma mock has read methods only, so a read that deletes throws. */
import type { NextRequest } from 'next/server';
import { getServerSession } from 'next-auth/next';
import prisma from '@/lib/prisma';
import { GET } from '../route';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/prisma', () => ({ __esModule: true, default: { integrationErrorLog: { findMany: jest.fn().mockResolvedValue([]) } } }));

it('lists the errors within their retention and deletes nothing', async () => {
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 1, isSysadmin: true } });

    const res = await GET(new Request('http://localhost:4000/api/system-status/links') as unknown as NextRequest);

    expect(res.status).toBe(200);
    expect(jest.mocked(prisma.integrationErrorLog.findMany).mock.calls[0][0]?.where).toEqual({
        NOT: { timestamp: { lt: expect.any(Date) }, NOT: { source: { in: ['email', 'post-event-email'] }, resolvedAt: null } },
    });
});
