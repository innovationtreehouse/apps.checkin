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
        bulkSendItem: { groupBy: jest.fn(), findMany: jest.fn() },
        emailOutbox: { findMany: jest.fn() },
    },
}));

const { NextRequest } = jest.requireActual<{ NextRequest: typeof NextRequestType }>('next/server');
const mockSession = getServerSession as jest.MockedFunction<typeof getServerSession>;
const db = prisma as unknown as {
    bulkSend: { findFirst: jest.Mock };
    bulkSendItem: { groupBy: jest.Mock; findMany: jest.Mock };
    emailOutbox: { findMany: jest.Mock };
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
                counts: { queued: 0, sent: 10, failed: 1, skipped_denied: 0, skipped_not_member: 0, skipped_not_audience: 0, sending: 0, stuck: 0, dismissed: 0, total: 11 },
            },
        });
    });
});

describe('GET /api/outreach/status: a message handed to the email outbox', () => {
    const MIN = 60 * 1000;
    const minutesAgo = (m: number) => new Date(Date.now() - m * MIN);

    /** Items 1..n are "sending"; `rows` are their outbox rows, by item id. */
    function handedOver(rows: Record<number, { status: string; claimedAt?: Date | null }>, items = Object.keys(rows).map(Number)) {
        db.bulkSendItem.groupBy.mockResolvedValue([{ status: 'sending', _count: { _all: items.length } }]);
        db.bulkSendItem.findMany.mockResolvedValue(items.map((id) => ({ id })));
        db.emailOutbox.findMany.mockResolvedValue(
            Object.entries(rows).map(([id, r]) => ({ idempotencyKey: `outreach-item-${id}`, status: r.status, claimedAt: r.claimedAt ?? null })),
        );
    }

    async function counts() {
        mockSession.mockResolvedValue({ user: { id: 9, isBoardMember: true }, expires: '2099-01-01' });
        const res = await get();
        expect(res.status).toBe(200);
        return (await res.json()).lastCompleted.counts;
    }

    it('counts a message cut off mid-send as stuck, not as sending', async () => {
        handedOver({ 1: { status: 'PENDING', claimedAt: minutesAgo(20) } });
        expect(await counts()).toMatchObject({ sending: 0, stuck: 1, failed: 0, total: 1 });
    });

    it('counts a dismissed message as dismissed, not as failed', async () => {
        handedOver({ 1: { status: 'DISMISSED' } });
        expect(await counts()).toMatchObject({ dismissed: 1, failed: 0, stuck: 0, total: 1 });
    });

    it('counts each message by its outbox row', async () => {
        handedOver({
            1: { status: 'SENT' },
            2: { status: 'FAILED' },
            3: { status: 'UNCONFIRMED' },
            4: { status: 'PENDING' },
            5: { status: 'PENDING', claimedAt: minutesAgo(2) },
        });
        expect(await counts()).toMatchObject({ sent: 1, stuck: 2, sending: 2, dismissed: 0, failed: 0, total: 5 });
        expect(db.emailOutbox.findMany).toHaveBeenCalledWith(expect.objectContaining({
            where: { idempotencyKey: { in: ['outreach-item-1', 'outreach-item-2', 'outreach-item-3', 'outreach-item-4', 'outreach-item-5'] } },
        }));
    });

    it('leaves a "sending" item with no outbox row as sending', async () => {
        handedOver({}, [1]);
        expect(await counts()).toMatchObject({ sending: 1, stuck: 0, total: 1 });
    });

    it('reads no outbox rows when nothing is sending', async () => {
        expect(await counts()).toMatchObject({ sent: 10, failed: 1, stuck: 0, dismissed: 0 });
        expect(db.emailOutbox.findMany).not.toHaveBeenCalled();
    });
});
