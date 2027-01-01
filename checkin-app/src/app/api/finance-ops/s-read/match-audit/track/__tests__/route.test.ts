/**
 * @jest-environment node
 */
/**
 * Unit tests for POST /api/finance-ops/s-read/match-audit/track — the deny paths
 * (401 anon / 403 non-board through the REAL handler(), asserting no exception is
 * ever raised) and the per-kind re-validation: each kind re-derives its gap
 * condition from raw Prisma columns / mirror presence, so a stale panel (a row
 * already resolved since the audit ran) is rejected with 409, not tracked. The
 * dedup behavior of recordPaymentException itself is reconcile.ts's tested
 * concern — here we only assert the route forwards to it (or doesn't), inside
 * the transaction that writes the audit row.
 */
import type { NextRequest } from 'next/server';
import { POST } from '../route';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));

const prismaMock = {
    orgMembershipProcess: { findFirst: jest.fn(), findUnique: jest.fn() },
    programParticipant: { findFirst: jest.fn(), findUnique: jest.fn() },
    auditLog: { create: jest.fn() },
    paymentException: { findFirst: jest.fn() },
    $transaction: jest.fn(),
};
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        orgMembershipProcess: {
            findFirst: (...a: unknown[]) => prismaMock.orgMembershipProcess.findFirst(...a),
            findUnique: (...a: unknown[]) => prismaMock.orgMembershipProcess.findUnique(...a),
        },
        programParticipant: {
            findFirst: (...a: unknown[]) => prismaMock.programParticipant.findFirst(...a),
            findUnique: (...a: unknown[]) => prismaMock.programParticipant.findUnique(...a),
        },
        auditLog: { create: (...a: unknown[]) => prismaMock.auditLog.create(...a) },
        paymentException: { findFirst: (...a: unknown[]) => prismaMock.paymentException.findFirst(...a) },
        $transaction: (fn: (tx: unknown) => unknown) => prismaMock.$transaction(fn),
    },
}));

const mirrorMock = {
    isConfigured: jest.fn(),
    ordersByLegacyIds: jest.fn(),
    orderLegacyIdsPresent: jest.fn(),
};
jest.mock('@/lib/shopifyRead/client', () => ({
    isConfigured: () => mirrorMock.isConfigured(),
    ordersByLegacyIds: (...a: unknown[]) => mirrorMock.ordersByLegacyIds(...a),
    orderLegacyIdsPresent: (...a: unknown[]) => mirrorMock.orderLegacyIdsPresent(...a),
}));

// Keep the real isPaid (a pure predicate the tests need correct), spy only on
// recordPaymentException — the write path this route must never hit on a deny
// or stale-row rejection.
const recordPaymentExceptionMock = jest.fn();
jest.mock('@/lib/finance/reconcile/exceptions', () => ({
    ...jest.requireActual('@/lib/finance/reconcile/exceptions'),
    recordPaymentException: (_tx: unknown, ...a: unknown[]) => recordPaymentExceptionMock(...a),
}));
const enqueueMock = jest.fn();
jest.mock('@/lib/membership/boardAlerts', () => ({
    enqueueBoardPaymentException: (...a: unknown[]) => enqueueMock(...a),
}));
const deliverMock = jest.fn();
jest.mock('@/lib/emailOutbox', () => ({ deliverOutbox: (...a: unknown[]) => deliverMock(...a) }));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const mockSession = require('next-auth/next').getServerSession;

const req = (body: unknown) =>
    new Request('http://localhost/api/finance-ops/s-read/match-audit/track', {
        method: 'POST',
        body: JSON.stringify(body),
    }) as unknown as NextRequest;

const asBoard = () => mockSession.mockResolvedValue({ user: { id: 5, isBoardMember: true } });

const paidOrder = (legacyId: string, over: Partial<Record<string, unknown>> = {}) => ({
    legacyId,
    financialStatus: 'PAID',
    cancelledAt: null,
    totalRefundedCents: 0,
    ...over,
});

beforeEach(() => {
    jest.clearAllMocks();
    prismaMock.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(jest.requireMock('@/lib/prisma').default));
    enqueueMock.mockResolvedValue([]);
    mirrorMock.isConfigured.mockReturnValue(true);
    mirrorMock.ordersByLegacyIds.mockResolvedValue([]);
    mirrorMock.orderLegacyIdsPresent.mockResolvedValue(new Set());
    prismaMock.orgMembershipProcess.findFirst.mockResolvedValue(null);
    prismaMock.orgMembershipProcess.findUnique.mockResolvedValue(null);
    prismaMock.programParticipant.findFirst.mockResolvedValue(null);
    prismaMock.programParticipant.findUnique.mockResolvedValue(null);
    recordPaymentExceptionMock.mockResolvedValue(null);
});

it('401 when unauthenticated, without raising anything', async () => {
    mockSession.mockResolvedValue(null);
    const res = await POST(req({ kind: 'order', shopifyOrderId: '900' }));
    expect(res.status).toBe(401);
    expect(recordPaymentExceptionMock).not.toHaveBeenCalled();
    expect(prismaMock.orgMembershipProcess.findFirst).not.toHaveBeenCalled();
});

it('403 for a signed-in member without the board role, without raising anything', async () => {
    mockSession.mockResolvedValue({ user: { id: 5, isSysadmin: false, isBoardMember: false } });
    const res = await POST(req({ kind: 'order', shopifyOrderId: '900' }));
    expect(res.status).toBe(403);
    expect(recordPaymentExceptionMock).not.toHaveBeenCalled();
});

it('403 for a sysadmin who is not on the board, without raising anything', async () => {
    mockSession.mockResolvedValue({ user: { id: 5, isSysadmin: true, isBoardMember: false } });
    const res = await POST(req({ kind: 'order', shopifyOrderId: '900' }));
    expect(res.status).toBe(403);
    expect(recordPaymentExceptionMock).not.toHaveBeenCalled();
});

it('503 when the mirror is unwired', async () => {
    asBoard();
    mirrorMock.isConfigured.mockReturnValue(false);
    const res = await POST(req({ kind: 'order', shopifyOrderId: '900' }));
    expect(res.status).toBe(503);
    expect(recordPaymentExceptionMock).not.toHaveBeenCalled();
});

describe('bad body', () => {
    beforeEach(asBoard);

    it('400 when kind is missing or unrecognised', async () => {
        expect((await POST(req({}))).status).toBe(400);
        expect((await POST(req({ kind: 'bogus' }))).status).toBe(400);
        expect(recordPaymentExceptionMock).not.toHaveBeenCalled();
    });

    it.each([
        ['is not JSON', '{'],
        ['is null', 'null'],
        ['is a string', '"order"'],
    ])('400 when the body %s', async (_what, body) => {
        const request = new Request('http://localhost/api/finance-ops/s-read/match-audit/track', { method: 'POST', body }) as unknown as NextRequest;
        expect((await POST(request)).status).toBe(400);
        expect(recordPaymentExceptionMock).not.toHaveBeenCalled();
    });

    it('400 when a membership processId is not numeric', async () => {
        const res = await POST(req({ kind: 'membership', processId: 'abc' }));
        expect(res.status).toBe(400);
        expect(recordPaymentExceptionMock).not.toHaveBeenCalled();
    });
});

describe('kind: order', () => {
    beforeEach(asBoard);

    it('paid, unclaimed → 200 tracked, raises UNMATCHED_ORDER keyed by shopifyOrderId', async () => {
        mirrorMock.ordersByLegacyIds.mockResolvedValue([paidOrder('900')]);
        const res = await POST(req({ kind: 'order', shopifyOrderId: '900' }));
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ tracked: true });
        expect(recordPaymentExceptionMock).toHaveBeenCalledWith('UNMATCHED_ORDER', { shopifyOrderId: '900', reopen: true, reason: 'A board member flagged this paid order from the match audit: nothing in the app matched it.' });
        expect(prismaMock.auditLog.create).toHaveBeenCalledWith({
            data: expect.objectContaining({
                actorId: 5,
                actorSystem: null,
                tableName: 'MATCH_AUDIT_TRACK',
                newData: { kind: 'order', shopifyOrderId: '900' },
            }),
        });
    });

    it('409 when the order is no longer paid (refunded since the audit) — not raised', async () => {
        mirrorMock.ordersByLegacyIds.mockResolvedValue([paidOrder('901', { financialStatus: 'REFUNDED', totalRefundedCents: 5000 })]);
        const res = await POST(req({ kind: 'order', shopifyOrderId: '901' }));
        expect(res.status).toBe(409);
        expect(recordPaymentExceptionMock).not.toHaveBeenCalled();
        expect(prismaMock.auditLog.create).not.toHaveBeenCalled();
    });

    it('409 when a membership process has since claimed the order — not raised', async () => {
        mirrorMock.ordersByLegacyIds.mockResolvedValue([paidOrder('902')]);
        prismaMock.orgMembershipProcess.findFirst.mockResolvedValue({ id: 1 });
        const res = await POST(req({ kind: 'order', shopifyOrderId: '902' }));
        expect(res.status).toBe(409);
        expect(recordPaymentExceptionMock).not.toHaveBeenCalled();
    });

    it('looks for a claiming application by the match audit\'s rule, so a closed or blocked one does not refuse the click', async () => {
        mirrorMock.ordersByLegacyIds.mockResolvedValue([paidOrder('902')]);
        expect((await POST(req({ kind: 'order', shopifyOrderId: '902' }))).status).toBe(200);
        expect(prismaMock.orgMembershipProcess.findFirst.mock.calls[0][0].where).toEqual({ shopifyOrderId: '902', status: { notIn: ['ARCHIVED', 'BLOCKED'] } });
    });

    it('409 when a program enrollment has since claimed the order — not raised', async () => {
        mirrorMock.ordersByLegacyIds.mockResolvedValue([paidOrder('903')]);
        prismaMock.programParticipant.findFirst.mockResolvedValue({ programId: 7 });
        const res = await POST(req({ kind: 'order', shopifyOrderId: '903' }));
        expect(res.status).toBe(409);
        expect(recordPaymentExceptionMock).not.toHaveBeenCalled();
    });

    it('409 when the order is not found in the mirror at all', async () => {
        mirrorMock.ordersByLegacyIds.mockResolvedValue([]);
        const res = await POST(req({ kind: 'order', shopifyOrderId: '904' }));
        expect(res.status).toBe(409);
        expect(recordPaymentExceptionMock).not.toHaveBeenCalled();
    });

    it('idempotent repeat click: 200 both times, simply forwards to recordPaymentException each time', async () => {
        mirrorMock.ordersByLegacyIds.mockResolvedValue([paidOrder('905')]);
        const first = await POST(req({ kind: 'order', shopifyOrderId: '905' }));
        const second = await POST(req({ kind: 'order', shopifyOrderId: '905' }));
        expect(first.status).toBe(200);
        expect(second.status).toBe(200);
        expect(recordPaymentExceptionMock).toHaveBeenCalledTimes(2);
    });

    it('concurrent click that loses the unique-index race: 200 tracked by the existing exception, audited', async () => {
        mirrorMock.ordersByLegacyIds.mockResolvedValue([paidOrder('906')]);
        recordPaymentExceptionMock.mockRejectedValue(Object.assign(new Error('unique'), { code: 'P2002' }));
        prismaMock.paymentException.findFirst.mockResolvedValue({ id: 11 });
        const res = await POST(req({ kind: 'order', shopifyOrderId: '906' }));
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ tracked: true });
        expect(prismaMock.paymentException.findFirst).toHaveBeenCalledWith({
            where: { kind: 'UNMATCHED_ORDER', shopifyOrderId: '906', personId: null },
            select: { id: true },
        });
        expect(prismaMock.auditLog.create).toHaveBeenCalledWith({
            data: expect.objectContaining({ actorId: 5, tableName: 'MATCH_AUDIT_TRACK', newData: { kind: 'order', shopifyOrderId: '906' } }),
        });
        expect(enqueueMock).not.toHaveBeenCalled();
        expect(deliverMock).toHaveBeenCalledWith([]);
    });

    it('writes the Board email in the tracking transaction and sends it after commit', async () => {
        mirrorMock.ordersByLegacyIds.mockResolvedValue([paidOrder('908')]);
        const notice = { kind: 'UNMATCHED_ORDER', severity: 'CRITICAL', exceptionId: 12 };
        recordPaymentExceptionMock.mockResolvedValue(notice);
        enqueueMock.mockResolvedValue([77]);
        const tx = Object.create(jest.requireMock('@/lib/prisma').default);
        prismaMock.$transaction.mockImplementationOnce((fn: (t: unknown) => unknown) => fn(tx));
        const res = await POST(req({ kind: 'order', shopifyOrderId: '908' }));
        expect(res.status).toBe(200);
        expect(enqueueMock).toHaveBeenCalledWith(tx, 'UNMATCHED_ORDER', 'CRITICAL', 12);
        expect(deliverMock).toHaveBeenCalledWith([77]);
    });

    it('sends nothing when the tracking transaction rolls back', async () => {
        mirrorMock.ordersByLegacyIds.mockResolvedValue([paidOrder('909')]);
        recordPaymentExceptionMock.mockResolvedValue({ kind: 'UNMATCHED_ORDER', severity: 'CRITICAL', exceptionId: 13 });
        enqueueMock.mockResolvedValue([78]);
        const tx = Object.create(jest.requireMock('@/lib/prisma').default);
        prismaMock.$transaction.mockImplementationOnce(async (fn: (t: unknown) => unknown) => {
            await fn(tx);
            throw new Error('commit failed');
        });
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const res = await POST(req({ kind: 'order', shopifyOrderId: '909' }));
        errorSpy.mockRestore();
        expect(res.status).toBe(500);
        expect(enqueueMock).toHaveBeenCalledWith(tx, 'UNMATCHED_ORDER', 'CRITICAL', 13);
        expect(deliverMock).not.toHaveBeenCalled();
    });

    it('a unique violation with no exception to show for it is still a 500', async () => {
        mirrorMock.ordersByLegacyIds.mockResolvedValue([paidOrder('907')]);
        recordPaymentExceptionMock.mockRejectedValue(Object.assign(new Error('unique'), { code: 'P2002' }));
        prismaMock.paymentException.findFirst.mockResolvedValue(null);
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const res = await POST(req({ kind: 'order', shopifyOrderId: '907' }));
        errorSpy.mockRestore();
        expect(res.status).toBe(500);
        expect(prismaMock.auditLog.create).not.toHaveBeenCalled();
    });
});

describe('kind: membership', () => {
    beforeEach(asBoard);

    it('active, no order, no manual payment → 200 tracked, raises ACTIVE_WITHOUT_PAYMENT keyed by processId', async () => {
        prismaMock.orgMembershipProcess.findUnique.mockResolvedValue({
            status: 'ACTIVE', kind: 'INITIAL', shopifyOrderId: null, manualPaymentById: null,
        });
        const res = await POST(req({ kind: 'membership', processId: 42 }));
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ tracked: true });
        expect(recordPaymentExceptionMock).toHaveBeenCalledWith('ACTIVE_WITHOUT_PAYMENT', { processId: 42, reason: 'Active with no store order and no Board-recorded payment on record.' });
    });

    it('409 when the payment has since been recorded manually', async () => {
        prismaMock.orgMembershipProcess.findUnique.mockResolvedValue({
            status: 'ACTIVE', kind: 'INITIAL', shopifyOrderId: null, manualPaymentById: 7,
        });
        const res = await POST(req({ kind: 'membership', processId: 42 }));
        expect(res.status).toBe(409);
        expect(recordPaymentExceptionMock).not.toHaveBeenCalled();
    });

    it('409 when the order is now present in the mirror', async () => {
        prismaMock.orgMembershipProcess.findUnique.mockResolvedValue({
            status: 'ACTIVE', kind: 'INITIAL', shopifyOrderId: '800', manualPaymentById: null,
        });
        mirrorMock.orderLegacyIdsPresent.mockResolvedValue(new Set(['800']));
        const res = await POST(req({ kind: 'membership', processId: 42 }));
        expect(res.status).toBe(409);
        expect(recordPaymentExceptionMock).not.toHaveBeenCalled();
    });

    it('recorded order absent from the mirror → PAYMENT_UNVERIFIABLE, not ACTIVE_WITHOUT_PAYMENT', async () => {
        prismaMock.orgMembershipProcess.findUnique.mockResolvedValue({
            status: 'ACTIVE', kind: 'RENEWAL', shopifyOrderId: '801', manualPaymentById: null,
        });
        mirrorMock.orderLegacyIdsPresent.mockResolvedValue(new Set()); // 801 not present
        const res = await POST(req({ kind: 'membership', processId: 42 }));
        expect(res.status).toBe(200);
        // A payment IS on record (order 801) — it just can't be verified.
        expect(recordPaymentExceptionMock).toHaveBeenCalledWith('PAYMENT_UNVERIFIABLE', { processId: 42, reason: expect.stringMatching(/the Shopify copy does not hold that order/) });
    });

    it('a paid application owed a refund is in the swept population → 200 tracked', async () => {
        prismaMock.orgMembershipProcess.findUnique.mockResolvedValue({
            status: 'PENDING_REFUND', kind: 'INITIAL', shopifyOrderId: null, manualPaymentById: null,
        });
        const res = await POST(req({ kind: 'membership', processId: 42 }));
        expect(res.status).toBe(200);
        expect(recordPaymentExceptionMock).toHaveBeenCalledWith('ACTIVE_WITHOUT_PAYMENT', { processId: 42, reason: 'Active with no store order and no Board-recorded payment on record.' });
    });

    it('409 for a process outside the audit-swept status/kind population', async () => {
        prismaMock.orgMembershipProcess.findUnique.mockResolvedValue({
            status: 'PENDING_PAYMENT', kind: 'INITIAL', shopifyOrderId: null, manualPaymentById: null,
        });
        const res = await POST(req({ kind: 'membership', processId: 42 }));
        expect(res.status).toBe(409);
        expect(recordPaymentExceptionMock).not.toHaveBeenCalled();
    });

    it('404 when the process no longer exists', async () => {
        const res = await POST(req({ kind: 'membership', processId: 42 }));
        expect(res.status).toBe(404);
        expect(recordPaymentExceptionMock).not.toHaveBeenCalled();
    });
});

describe('kind: enrollment', () => {
    beforeEach(asBoard);

    it('active, no order, no scholarship stamp → 200 tracked, raises ACTIVE_WITHOUT_PAYMENT keyed by (programId, personId)', async () => {
        prismaMock.programParticipant.findUnique.mockResolvedValue({
            status: 'ACTIVE', shopifyOrderId: null, wasOrgMemberAtApproval: null,
        });
        const res = await POST(req({ kind: 'enrollment', programId: 7, personId: 9 }));
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ tracked: true });
        expect(recordPaymentExceptionMock).toHaveBeenCalledWith('ACTIVE_WITHOUT_PAYMENT', { programId: 7, personId: 9, reason: 'Active with no store order and no Board-recorded payment on record.' });
    });

    it('409 when since scholarship-approved', async () => {
        prismaMock.programParticipant.findUnique.mockResolvedValue({
            status: 'ACTIVE', shopifyOrderId: null, wasOrgMemberAtApproval: true,
        });
        const res = await POST(req({ kind: 'enrollment', programId: 7, personId: 9 }));
        expect(res.status).toBe(409);
        expect(recordPaymentExceptionMock).not.toHaveBeenCalled();
    });

    it('recorded order absent from the mirror → PAYMENT_UNVERIFIABLE, not ACTIVE_WITHOUT_PAYMENT', async () => {
        prismaMock.programParticipant.findUnique.mockResolvedValue({
            status: 'ACTIVE', shopifyOrderId: '802', wasOrgMemberAtApproval: null,
        });
        mirrorMock.orderLegacyIdsPresent.mockResolvedValue(new Set()); // 802 not present
        const res = await POST(req({ kind: 'enrollment', programId: 7, personId: 9 }));
        expect(res.status).toBe(200);
        expect(recordPaymentExceptionMock).toHaveBeenCalledWith('PAYMENT_UNVERIFIABLE', { programId: 7, personId: 9, reason: expect.stringMatching(/the Shopify copy does not hold that order/) });
    });

    it('409 when the recorded order is now present in the mirror', async () => {
        prismaMock.programParticipant.findUnique.mockResolvedValue({
            status: 'ACTIVE', shopifyOrderId: '803', wasOrgMemberAtApproval: null,
        });
        mirrorMock.orderLegacyIdsPresent.mockResolvedValue(new Set(['803']));
        const res = await POST(req({ kind: 'enrollment', programId: 7, personId: 9 }));
        expect(res.status).toBe(409);
        expect(recordPaymentExceptionMock).not.toHaveBeenCalled();
    });

    it('409 when no longer ACTIVE', async () => {
        prismaMock.programParticipant.findUnique.mockResolvedValue({
            status: 'PENDING', shopifyOrderId: null, wasOrgMemberAtApproval: null,
        });
        const res = await POST(req({ kind: 'enrollment', programId: 7, personId: 9 }));
        expect(res.status).toBe(409);
        expect(recordPaymentExceptionMock).not.toHaveBeenCalled();
    });

    it('404 when the enrollment no longer exists', async () => {
        const res = await POST(req({ kind: 'enrollment', programId: 7, personId: 9 }));
        expect(res.status).toBe(404);
        expect(recordPaymentExceptionMock).not.toHaveBeenCalled();
    });
});
