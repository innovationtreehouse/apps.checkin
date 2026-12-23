/**
 * @jest-environment node
 *
 * PATCH /api/finance-ops/payments/[id]: a board member may not claim, unclaim
 * or resolve a payment problem about themselves or their own household — whether
 * the link is the exception's person, its membership process, or the order's
 * payer. withAuth is a passthrough so the handler sees the injected session.
 */
jest.mock('@/lib/auth', () => ({
    withAuth: (_opts: unknown, handler: (req: Request, auth: unknown, ctx: unknown) => unknown) =>
        (req: Request, auth: unknown, ctx: unknown) => handler(req, auth, ctx),
}));
// The shared prisma mock has no $transaction; this one runs the callback on itself.
jest.mock('@/lib/prisma', () => {
    const models: Record<string, unknown> = {};
    const client = new Proxy(models, { get: (target, prop: string) => (target[prop] ??= {}) });
    models.$transaction = (fn: (tx: unknown) => unknown) => fn(client);
    return { __esModule: true, default: client };
});
jest.mock('@/lib/shopifyRead/client', () => ({
    ordersByLegacyIds: jest.fn(),
    orderAttr: (o: { noteAttributes?: { key: string; value: string }[] | null }, key: string) =>
        o.noteAttributes?.find((a) => a.key === key)?.value ?? null,
}));

jest.mock('@/lib/finance/reconcile/wonDispute', () => ({ clearWonDispute: jest.fn() }));

import { PATCH } from '../route';
import { ServiceError } from '@checkin/component-kit';
import { clearWonDispute } from '@/lib/finance/reconcile/wonDispute';
import prisma from '@/lib/prisma';
import { ordersByLegacyIds } from '@/lib/shopifyRead/client';
import { SELF_GRANT_REFUSAL_TABLE } from '@/lib/membership/selfGrantGuard';

const ACTOR_ID = 7;
const ACTOR_HOUSEHOLD = 2;
const OTHER_HOUSEHOLD = 9;

const ordersMock = ordersByLegacyIds as jest.Mock;
let householdById: Record<number, number>;
let exception: { personId: number | null; processId: number | null; shopifyOrderId: string | null };

beforeEach(() => {
    householdById = { [ACTOR_ID]: ACTOR_HOUSEHOLD, 20: OTHER_HOUSEHOLD, 21: ACTOR_HOUSEHOLD, 22: OTHER_HOUSEHOLD };
    exception = { personId: null, processId: null, shopifyOrderId: null };
    prisma.person.findUnique = jest.fn(async ({ where }: { where: { id: number } }) =>
        where.id in householdById ? { householdId: householdById[where.id] } : null,
    ) as jest.Mock;
    prisma.person.findMany = jest.fn().mockResolvedValue([]);
    prisma.personMerge.findUnique = jest.fn().mockResolvedValue(null);
    prisma.paymentException.findUnique = jest.fn(async () => exception) as jest.Mock;
    prisma.paymentException.updateMany = jest.fn().mockResolvedValue({ count: 1 });
    prisma.orgMembershipProcess.findUnique = jest.fn().mockResolvedValue(null);
    prisma.auditLog.create = jest.fn().mockResolvedValue({});
    ordersMock.mockReset().mockResolvedValue([]);
});

function call(action = 'resolve') {
    return callWithBody(JSON.stringify({ action, note: 'done' }));
}

function callWithBody(body: string, id = '5') {
    const req = new Request('http://localhost/api/finance-ops/payments/5', { method: 'PATCH', body });
    const auth = { type: 'session', user: { id: ACTOR_ID, isBoardMember: true } };
    // The passthrough mock above takes (req, auth, ctx); the real wrapper's type takes (req, ctx).
    const handler = PATCH as unknown as (r: Request, a: unknown, c: unknown) => Promise<Response>;
    return handler(req, auth, { params: Promise.resolve({ id }) });
}

describe('PATCH /api/finance-ops/payments/[id] — own-household guard', () => {
    it('resolves an exception about another household', async () => {
        exception.personId = 20;
        const res = await call();
        expect(res.status).toBe(200);
        expect(prisma.paymentException.updateMany).toHaveBeenCalled();
    });

    it('refuses an exception about the actor and audits the refusal', async () => {
        exception.personId = ACTOR_ID;
        const res = await call();
        expect(res.status).toBe(403);
        expect(prisma.paymentException.updateMany).not.toHaveBeenCalled();
        expect(prisma.auditLog.create).toHaveBeenCalledTimes(1);
        expect((prisma.auditLog.create as jest.Mock).mock.calls[0][0].data).toMatchObject({
            actorId: ACTOR_ID,
            tableName: SELF_GRANT_REFUSAL_TABLE,
            newData: { reason: 'own_household', table: 'PaymentException', attempted: { action: 'resolve' } },
        });
    });

    it("refuses an exception about someone in the actor's household, for claim and unclaim too", async () => {
        exception.personId = 21;
        expect((await call('resolve')).status).toBe(403);
        expect((await call('claim')).status).toBe(403);
        expect((await call('unclaim')).status).toBe(403);
        expect(prisma.paymentException.updateMany).not.toHaveBeenCalled();
    });

    it("refuses an exception on the actor's household's membership process", async () => {
        exception.processId = 3;
        (prisma.orgMembershipProcess.findUnique as jest.Mock).mockResolvedValue({
            orgMembership: { householdId: ACTOR_HOUSEHOLD },
            subjectPersonId: null,
        });
        expect((await call()).status).toBe(403);
    });

    it("refuses an exception whose background-check subject is in the actor's household", async () => {
        exception.processId = 3;
        (prisma.orgMembershipProcess.findUnique as jest.Mock).mockResolvedValue({ orgMembership: null, subjectPersonId: 21 });
        expect((await call()).status).toBe(403);
    });

    it('refuses when the actor is the order payer', async () => {
        exception.shopifyOrderId = '1001';
        ordersMock.mockResolvedValue([{ customerEmail: 'Me@Example.com' }]);
        (prisma.person.findMany as jest.Mock).mockResolvedValue([{ id: ACTOR_ID, email: 'me@example.com' }]);
        expect((await call()).status).toBe(403);
    });

    it("allows an order paid by someone outside the actor's household", async () => {
        exception.shopifyOrderId = '1001';
        ordersMock.mockResolvedValue([{ customerEmail: 'other@example.com' }]);
        (prisma.person.findMany as jest.Mock).mockResolvedValue([{ id: ACTOR_ID, email: 'me@example.com' }]);
        expect((await call()).status).toBe(200);
    });

    it("refuses with 503 when the order's payer can't be read", async () => {
        exception.shopifyOrderId = '1001';
        ordersMock.mockRejectedValue(new Error('mirror down'));
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        expect((await call()).status).toBe(503);
        expect(errorSpy).toHaveBeenCalled();
        errorSpy.mockRestore();
        expect(prisma.paymentException.updateMany).not.toHaveBeenCalled();
    });

    it("refuses when the exception's person is gone and the merge archive names a survivor in the actor's household", async () => {
        exception.personId = 30;
        (prisma.personMerge.findUnique as jest.Mock).mockImplementation(async ({ where }: { where: { fromId: number } }) =>
            where.fromId === 30 ? { toId: 21 } : null,
        );
        expect((await call()).status).toBe(403);
    });

    it("allows when the exception's person names no record and no merge", async () => {
        exception.personId = 30;
        expect((await call()).status).toBe(200);
    });

    it("refuses when any child the order names is in the actor's household, not just the recorded one", async () => {
        exception.personId = 20;
        exception.shopifyOrderId = '1001';
        ordersMock.mockResolvedValue([{ customerEmail: 'other@example.com', noteAttributes: [{ key: 'CheckMeIn_Account_ID', value: '20, 21' }] }]);
        expect((await call()).status).toBe(403);
    });

    it("allows when every child the order names is outside the actor's household", async () => {
        exception.personId = 20;
        exception.shopifyOrderId = '1001';
        ordersMock.mockResolvedValue([{ customerEmail: 'other@example.com', noteAttributes: [{ key: 'CheckMeIn_Account_ID', value: '20,22' }] }]);
        expect((await call()).status).toBe(200);
    });

    it('refuses an actor with no household', async () => {
        delete householdById[ACTOR_ID];
        exception.personId = 20;
        expect((await call()).status).toBe(403);
    });
});

describe('PATCH /api/finance-ops/payments/[id] — request body', () => {
    const RESOLVE_NEEDS_NOTE = 'Marking a payment problem as handled needs a note saying what was done about it, for example "refunded in the store"';

    it.each([
        ['malformed JSON', '{"action": "resolve"', 'Request body must be a JSON object'],
        ['a JSON null', 'null', 'Request body must be a JSON object'],
        ['a JSON array', '["resolve"]', 'Request body must be a JSON object'],
        ['an unknown action', JSON.stringify({ action: 'delete' }), "action must be 'claim', 'unclaim', 'resolve' or 'dispute_won'"],
        ['a won dispute with no note', JSON.stringify({ action: 'dispute_won' }), 'A won dispute needs a note saying how you know it was won'],
        ['a won dispute with a blank note', JSON.stringify({ action: 'dispute_won', note: '  ' }), 'A won dispute needs a note saying how you know it was won'],
        ['a resolve with no note', JSON.stringify({ action: 'resolve' }), RESOLVE_NEEDS_NOTE],
        ['a resolve with a null note', JSON.stringify({ action: 'resolve', note: null }), RESOLVE_NEEDS_NOTE],
        ['a resolve with an empty note', JSON.stringify({ action: 'resolve', note: '' }), RESOLVE_NEEDS_NOTE],
        ['a resolve with a note of only spaces', JSON.stringify({ action: 'resolve', note: '   ' }), RESOLVE_NEEDS_NOTE],
        ['a non-string note', JSON.stringify({ action: 'resolve', note: 42 }), 'note must be a string'],
    ])('refuses %s with a 400 and writes nothing', async (_label, body, message) => {
        const res = await callWithBody(body);
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ error: message });
        expect(prisma.paymentException.updateMany).not.toHaveBeenCalled();
        expect(prisma.auditLog.create).not.toHaveBeenCalled();
    });

    it('refuses an id that is not a number with a 400 and writes nothing', async () => {
        const res = await callWithBody(JSON.stringify({ action: 'claim' }), 'abc');
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ error: 'Invalid exception ID' });
        expect(prisma.paymentException.updateMany).not.toHaveBeenCalled();
    });

    it('resolves with the trimmed note', async () => {
        exception.personId = 20;
        const res = await callWithBody(JSON.stringify({ action: 'resolve', note: ' Refunded in the store ' }));
        expect(res.status).toBe(200);
        expect((prisma.paymentException.updateMany as jest.Mock).mock.calls[0][0].data).toMatchObject({
            status: 'RESOLVED',
            resolutionNote: 'Refunded in the store',
        });
    });

    it.each([
        [{ action: 'claim' }, 'ACKNOWLEDGED'],
        [{ action: 'claim', note: null }, 'ACKNOWLEDGED'],
        [{ action: 'unclaim' }, 'OPEN'],
    ])('needs no note for %j', async (body, status) => {
        exception.personId = 20;
        const res = await callWithBody(JSON.stringify(body));
        expect(res.status).toBe(200);
        expect((prisma.paymentException.updateMany as jest.Mock).mock.calls[0][0].data).toMatchObject({ status });
    });
});

describe('PATCH /api/finance-ops/payments/[id] — status change and audit commit together', () => {
    type Write = { model: string; args: unknown };
    let committed: Write[];
    let auditCreate: jest.Mock;
    const client = prisma as unknown as { $transaction: unknown };
    const rootTransaction = client.$transaction;

    afterEach(() => {
        client.$transaction = rootTransaction;
    });

    beforeEach(() => {
        exception.personId = 20;
        committed = [];
        auditCreate = jest.fn().mockResolvedValue({});
        // Writes made on the tx are staged and land only if the callback returns.
        client.$transaction = async (fn: (tx: unknown) => unknown) => {
            const staged: Write[] = [];
            const tx = {
                paymentException: {
                    updateMany: async (args: unknown) => {
                        staged.push({ model: 'paymentException', args });
                        return { count: 1 };
                    },
                },
                auditLog: {
                    create: async (args: unknown) => {
                        await auditCreate(args);
                        staged.push({ model: 'auditLog', args });
                        return {};
                    },
                },
            };
            const result = await fn(tx);
            committed.push(...staged);
            return result;
        };
    });

    it('commits the status change with its audit row', async () => {
        const res = await call('resolve');
        expect(res.status).toBe(200);
        expect(committed.map((w) => w.model)).toEqual(['paymentException', 'auditLog']);
        expect(committed[0].args).toMatchObject({
            where: { id: 5, status: { in: ['OPEN', 'ACKNOWLEDGED'] } },
            data: { status: 'RESOLVED', resolvedById: ACTOR_ID, resolutionNote: 'done' },
        });
        expect(committed[1].args).toMatchObject({
            data: { actorId: ACTOR_ID, action: 'EDIT', tableName: 'PaymentException', affectedEntityId: 5 },
        });
        expect(prisma.paymentException.updateMany).not.toHaveBeenCalled();
    });

    it('leaves no status change when the audit write fails', async () => {
        auditCreate.mockRejectedValue(new Error('audit insert failed'));
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const res = await call('claim');
        errorSpy.mockRestore();
        expect(res.status).toBe(500);
        expect(committed).toEqual([]);
        expect(prisma.paymentException.updateMany).not.toHaveBeenCalled();
    });
});

describe('PATCH /api/finance-ops/payments/[id] — claim and unclaim', () => {
    const update = () => (prisma.paymentException.updateMany as jest.Mock).mock.calls[0][0];

    beforeEach(() => {
        exception.personId = 20;
    });

    it('claims an open problem for the actor only', async () => {
        expect((await call('claim')).status).toBe(200);
        expect(update()).toEqual({
            where: { id: 5, status: { in: ['OPEN'] } },
            data: { status: 'ACKNOWLEDGED', claimedById: ACTOR_ID, claimedAt: expect.any(Date) },
        });
    });

    it('unclaims a claimed problem, whoever claimed it', async () => {
        expect((await call('unclaim')).status).toBe(200);
        expect(update()).toEqual({
            where: { id: 5, status: { in: ['ACKNOWLEDGED'] } },
            data: { status: 'OPEN', claimedById: null, claimedAt: null },
        });
    });

    it.each([
        ['claim', 'This payment problem is already claimed or handled.'],
        ['unclaim', 'This payment problem is not claimed.'],
        ['resolve', 'This payment problem is already handled.'],
    ])('refuses %s with a 409 when the problem has moved on, auditing nothing', async (action, message) => {
        (prisma.paymentException.updateMany as jest.Mock).mockResolvedValue({ count: 0 });
        const res = await call(action);
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ error: message });
        expect(prisma.auditLog.create).not.toHaveBeenCalled();
    });
});

describe('PATCH /api/finance-ops/payments/[id] — dispute won', () => {
    const clear = jest.mocked(clearWonDispute);
    const won = () => callWithBody(JSON.stringify({ action: 'dispute_won', note: ' Bank ruled for us on 12 Dec ' }));

    beforeEach(() => {
        clear.mockReset().mockResolvedValue([]);
        exception.personId = 20;
    });

    it('clears the reversal with the trimmed note', async () => {
        expect((await won()).status).toBe(200);
        expect(clear).toHaveBeenCalledWith(5, ACTOR_ID, 'Bank ruled for us on 12 Dec');
        expect(prisma.paymentException.updateMany).not.toHaveBeenCalled();
    });

    it("refuses one about the actor's own household before clearing anything", async () => {
        exception.personId = 21;
        expect((await won()).status).toBe(403);
        expect(clear).not.toHaveBeenCalled();
    });

    it('answers a refusal with its status and message', async () => {
        clear.mockRejectedValue(new ServiceError(409, 'This order was refunded or cancelled; only a dispute can be cleared.'));
        const res = await won();
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ error: 'This order was refunded or cancelled; only a dispute can be cleared.' });
    });
});
