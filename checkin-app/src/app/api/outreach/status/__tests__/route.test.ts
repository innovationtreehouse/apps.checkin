/**
 * @jest-environment node
 */
import { getServerSession } from 'next-auth/next';
import type { NextRequest as NextRequestType } from 'next/server';
import { GET } from '../route';
import prisma from '@/lib/prisma';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));

jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        bulkSend: { findFirst: jest.fn() },
        bulkSendItem: { groupBy: jest.fn() },
    },
}));

const { NextRequest } = jest.requireActual<{ NextRequest: typeof NextRequestType }>('next/server');
const mockSession = getServerSession as jest.MockedFunction<typeof getServerSession>;
const db = prisma as unknown as {
    bulkSend: { findFirst: jest.Mock };
    bulkSendItem: { groupBy: jest.Mock };
};

const sent = {
    id: 4,
    emailType: 'opening',
    audience: 'opening',
    senderId: 2,
    startedAt: '2026-11-01T10:00:00.000Z',
    completedAt: '2026-11-01T11:00:00.000Z',
};

async function get() {
    return GET(new NextRequest('http://localhost/api/outreach/status'), { params: Promise.resolve({}) });
}

beforeEach(() => {
    jest.clearAllMocks();
    db.bulkSend.findFirst.mockImplementation(async ({ where }: { where: { completedAt: unknown } }) => (where.completedAt === null ? null : sent));
    db.bulkSendItem.groupBy.mockResolvedValue([
        { status: 'sent', _count: { _all: 10 } },
        { status: 'failed', _count: { _all: 1 } },
    ]);
});

describe('GET /api/outreach/status', () => {
    it('refuses an anonymous caller with 401', async () => {
        mockSession.mockResolvedValue(null);
        const res = await get();
        expect(res.status).toBe(401);
        expect(db.bulkSend.findFirst).not.toHaveBeenCalled();
    });

    it('refuses a caller who is not board, sysadmin or operations with 403', async () => {
        mockSession.mockResolvedValue({ user: { id: 9, isKeyholder: true, isFinance: true }, expires: '2099-01-01' });
        const res = await get();
        expect(res.status).toBe(403);
        expect(db.bulkSend.findFirst).not.toHaveBeenCalled();
    });

    it('serves an operations volunteer the panel in the current shape', async () => {
        mockSession.mockResolvedValue({ user: { id: 9, isOperations: true }, expires: '2099-01-01' });
        const res = await get();
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
            inFlight: null,
            lastCompleted: {
                ...sent,
                counts: { queued: 0, sent: 10, failed: 1, skipped_denied: 0, skipped_not_member: 0, skipped_not_audience: 0, sending: 0, total: 11 },
            },
        });
    });
});
