/**
 * @jest-environment node
 *
 * POST /api/outreach/process-batch: each item that passes the send-time checks is claimed and
 * written to the email outbox in one transaction, and sent only after it commits. withAuth is a
 * passthrough; the outbox is stubbed to record the order of events.
 */
jest.mock('@/lib/auth', () => ({
    withAuth: (_opts: unknown, handler: (req: Request) => unknown) => (req: Request) => handler(req),
}));

const events: string[] = [];
const claimCounts: Record<number, number> = {};
const memberships: Record<number, string | null> = {};

function itemModel(where: string) {
    return {
        updateMany: jest.fn(async ({ where: w, data }: { where: { id: number }; data: { status: string } }) => {
            const count = data.status === 'sending' ? claimCounts[w.id] ?? 1 : 1;
            events.push(`${where} ${data.status} ${w.id} (${count})`);
            return { count };
        }),
    };
}

const tx = { bulkSendItem: itemModel('tx') };
const mockPrisma = {
    bulkSend: {
        findUnique: jest.fn(async () => ({ id: 3, emailType: 'opening', completedAt: null })),
        findFirst: jest.fn(async (): Promise<{ id: number; emailType: string; completedAt: Date | null } | null> => null),
        update: jest.fn(async () => ({})),
    },
    bulkSendItem: {
        ...itemModel('db'),
        findMany: jest.fn(async () => [
            { id: 1, personId: 101, email: 'one@example.org' },
            { id: 2, personId: 102, email: 'two@example.org' },
        ]),
        count: jest.fn(async () => 0),
    },
    person: {
        findUnique: jest.fn(async ({ where }: { where: { id: number } }) => {
            const status = memberships[where.id];
            return { name: `Person ${where.id}`, household: status === null ? null : { orgMembership: { status } } };
        }),
        count: jest.fn(async () => 1),
    },
    $transaction: jest.fn(async (fn: (client: typeof tx) => Promise<unknown>) => {
        events.push('begin');
        const result = await fn(tx);
        events.push('commit');
        return result;
    }),
};
jest.mock('@/lib/prisma', () => ({ __esModule: true, get default() { return mockPrisma; } }));

jest.mock('@/lib/outreach/render', () => ({
    ...jest.requireActual('@/lib/outreach/render'),
    resolveBoundary: jest.fn(async () => new Date(Date.UTC(2027, 7, 1))),
    outreachCtx: (name: string) => ({ name, deadline: '2027-08-01', actionLink: 'https://example.org/membership' }),
}));
jest.mock('@/lib/outreach/recipients', () => ({ outreachAudienceAt: jest.fn(async () => ({})) }));

const mockEnqueueKeyed = jest.fn(async (db: unknown, email: { idempotencyKey: string; to: string; about: string }) => {
    events.push(`write ${email.idempotencyKey} ${db === tx ? 'in tx' : 'outside tx'}`);
    return Number(email.idempotencyKey.replace('outreach-item-', '')) + 100;
});
const mockDeliverOutbox = jest.fn(async (ids: number[]) => {
    events.push(`send ${ids.join(',')}`);
});
jest.mock('@/lib/emailOutbox', () => ({
    enqueueKeyed: (db: unknown, email: { idempotencyKey: string; to: string; about: string }) => mockEnqueueKeyed(db, email),
    deliverOutbox: (ids: number[]) => mockDeliverOutbox(ids),
}));

import { POST } from '../route';

async function drain() {
    const res = await (POST as unknown as (req: Request) => Promise<Response>)(
        new Request('http://localhost/api/outreach/process-batch', { method: 'POST', body: JSON.stringify({ bulkSendId: 3 }) }),
    );
    expect(res.status).toBe(200);
    return res.json();
}

beforeEach(() => {
    jest.clearAllMocks();
    events.length = 0;
    for (const k of Object.keys(claimCounts)) delete claimCounts[Number(k)];
    memberships[101] = 'ACTIVE';
    memberships[102] = 'ACTIVE';
});

describe('POST /api/outreach/process-batch', () => {
    it('claims each item and writes its message under the item key in one transaction, then sends it after commit', async () => {
        const data = await drain();
        expect(events).toEqual([
            'begin', 'tx sending 1 (1)', 'write outreach-item-1 in tx', 'commit', 'send 101',
            'begin', 'tx sending 2 (1)', 'write outreach-item-2 in tx', 'commit', 'send 102',
        ]);
        expect(mockEnqueueKeyed).toHaveBeenCalledWith(tx, expect.objectContaining({ key: 'outreach.opening', to: 'one@example.org', about: 'to Person 101' }));
        expect(data).toEqual({ bulkSendId: 3, processed: 2, remaining: 0 });
    });

    it('skips an item that fails a send-time check without claiming, writing or sending it', async () => {
        memberships[101] = 'DENIED';
        memberships[102] = 'LAPSED';
        const data = await drain();
        expect(events).toEqual(['db skipped_denied 1 (1)', 'db skipped_not_member 2 (1)']);
        expect(mockPrisma.bulkSendItem.updateMany).toHaveBeenCalledWith({ where: { id: 1, status: 'queued' }, data: { status: 'skipped_denied' } });
        expect(data.processed).toBe(0);
    });

    it('writes and sends nothing for an item another call already claimed', async () => {
        claimCounts[1] = 0;
        await drain();
        expect(events).toEqual([
            'begin', 'tx sending 1 (0)', 'commit',
            'begin', 'tx sending 2 (1)', 'write outreach-item-2 in tx', 'commit', 'send 102',
        ]);
    });

    it('sends nothing when the outbox row cannot be written', async () => {
        mockEnqueueKeyed.mockRejectedValueOnce(new Error('database down'));
        await expect(drain()).rejects.toThrow('database down');
        expect(mockDeliverOutbox).not.toHaveBeenCalled();
    });

    describe('called with no body', () => {
        const drainCurrent = () => (POST as unknown as (req: Request) => Promise<Response>)(
            new Request('http://localhost/api/outreach/process-batch', { method: 'POST' }),
        );

        it('drains the newest send still in flight', async () => {
            mockPrisma.bulkSend.findFirst.mockResolvedValueOnce({ id: 5, emailType: 'opening', completedAt: null });
            const res = await drainCurrent();
            expect(await res.json()).toEqual({ bulkSendId: 5, processed: 2, remaining: 0 });
            expect(mockPrisma.bulkSend.findFirst).toHaveBeenCalledWith({ where: { completedAt: null }, orderBy: { id: 'desc' } });
            expect(mockPrisma.bulkSendItem.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { bulkSendId: 5, status: 'queued' } }));
        });

        it('sends nothing when no send is in flight', async () => {
            const res = await drainCurrent();
            expect(res.status).toBe(404);
            expect(events).toEqual([]);
        });
    });
});
