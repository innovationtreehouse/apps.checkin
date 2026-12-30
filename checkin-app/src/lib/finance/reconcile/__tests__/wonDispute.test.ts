/**
 * @jest-environment node
 */
/**
 * clearWonDispute: the Board's "Record dispute won" resolves an open CHARGEBACK, clears the
 * order's reversal row, unmarks the applications paid on it and settles a held one
 * again. It refuses anything that is not a dispute the Board can call won.
 */
import prisma from '@/lib/prisma';
import { clearWonDispute } from '@/lib/finance/reconcile/wonDispute';
import { settleAfterEvent } from '@/lib/membership/settleHouseholdBg';
import { orderDisputesReturned } from '@/lib/shopifyRead/client';
import { readLiveReversal } from '../liveOrder';

jest.mock('@/lib/membership/settleHouseholdBg', () => ({ settleAfterEvent: jest.fn() }));
jest.mock('@/lib/shopifyRead/client', () => ({ orderDisputesReturned: jest.fn() }));
jest.mock('../liveOrder', () => ({ readLiveReversal: jest.fn() }));
jest.mock('@/lib/prisma', () => {
    const tx = {
        orgMembershipProcess: { findMany: jest.fn(), count: jest.fn(), update: jest.fn() },
        orderReversal: { findUnique: jest.fn(), update: jest.fn() },
        paymentException: { count: jest.fn(), updateMany: jest.fn(), findMany: jest.fn() },
        auditLog: { create: jest.fn() },
        $queryRaw: jest.fn().mockResolvedValue([]),
        $executeRaw: jest.fn().mockResolvedValue(0),
    };
    const client = {
        paymentException: { findUnique: jest.fn() },
        $transaction: jest.fn((cb: (t: typeof tx) => unknown) => cb(tx)),
        tx,
    };
    return { __esModule: true, default: client };
});

type Tx = {
    orgMembershipProcess: { findMany: jest.Mock; count: jest.Mock; update: jest.Mock };
    orderReversal: { findUnique: jest.Mock; update: jest.Mock };
    paymentException: { count: jest.Mock; updateMany: jest.Mock; findMany: jest.Mock };
    auditLog: { create: jest.Mock };
};
const tx = (prisma as unknown as { tx: Tx }).tx;
const findException = jest.mocked(prisma.paymentException.findUnique);
const REVERSED_AT = new Date('2026-12-01T00:00:00Z');
const CLEARED_AT = new Date('2026-11-20T00:00:00Z');

beforeEach(() => {
    jest.clearAllMocks();
    findException.mockResolvedValue({ kind: 'CHARGEBACK', status: 'OPEN', shopifyOrderId: '9' } as never);
    tx.orgMembershipProcess.findMany
        .mockResolvedValueOnce([{ id: 4, orgMembershipId: 2 }])
        .mockResolvedValueOnce([{ id: 4, status: 'PENDING_BG_CLEARANCE', paymentReversedAt: REVERSED_AT, bgClearedAt: CLEARED_AT, orgMembership: { householdId: 30 } }]);
    tx.orgMembershipProcess.count.mockResolvedValue(0);
    tx.orderReversal.findUnique.mockResolvedValue({ kind: 'CHARGEBACK', clearedAt: null });
    tx.paymentException.count.mockResolvedValue(0);
    tx.paymentException.updateMany.mockResolvedValue({ count: 1 });
    tx.paymentException.findMany.mockResolvedValue([]);
    jest.mocked(orderDisputesReturned).mockResolvedValue(true);
    jest.mocked(readLiveReversal).mockResolvedValue(null);
});

test('resolves the dispute, clears the row, unmarks the held application and settles its household', async () => {
    expect(await clearWonDispute(5, 7, 'Bank ruled for us')).toEqual([4]);

    expect(tx.paymentException.updateMany).toHaveBeenCalledWith({
        where: { id: 5, status: { in: ['OPEN', 'ACKNOWLEDGED'] } },
        data: expect.objectContaining({ status: 'RESOLVED', resolvedById: 7, resolutionNote: 'Bank ruled for us' }),
    });
    expect(tx.orderReversal.update).toHaveBeenCalledWith({ where: { shopifyOrderId: '9' }, data: { clearedAt: expect.any(Date) } });
    expect(tx.orgMembershipProcess.update).toHaveBeenCalledWith({ where: { id: 4 }, data: { paymentReversedAt: null, bgClearedAt: null } });
    expect(tx.auditLog.create.mock.calls.map((c) => c[0].data.tableName)).toEqual(['PaymentException', 'OrgMembershipProcess']);
    expect(tx.paymentException.updateMany).toHaveBeenCalledTimes(1);
    expect(settleAfterEvent).toHaveBeenCalledWith(30, 'a won dispute', {}, { exceptionId: 5 });
    expect(orderDisputesReturned).toHaveBeenCalledWith('gid://shopify/Order/9');
});

test("resolves the order's open held-back-activation problems with the same note", async () => {
    tx.paymentException.findMany.mockResolvedValue([{ id: 11 }]);

    await clearWonDispute(5, 7, 'Bank ruled for us');

    expect(tx.paymentException.findMany).toHaveBeenCalledWith({
        where: { shopifyOrderId: '9', kind: { in: ['CHARGEBACK', 'REVERSED_BEFORE_ACTIVATION'] }, status: { not: 'RESOLVED' } },
        select: { id: true },
    });
    expect(tx.paymentException.updateMany).toHaveBeenLastCalledWith({
        where: { id: { in: [11] } },
        data: expect.objectContaining({ status: 'RESOLVED', resolutionNote: 'Bank ruled for us' }),
    });
    expect(tx.auditLog.create.mock.calls.filter((c) => c[0].data.tableName === 'PaymentException').map((c) => c[0].data.affectedEntityId)).toEqual([5, 11]);
    expect(tx.paymentException.count).toHaveBeenCalledWith({
        where: { shopifyOrderId: '9', kind: { in: ['REFUND', 'CANCELLED'] }, status: { not: 'RESOLVED' } },
    });
});

test('leaves an active application active: unmarks it and settles nothing', async () => {
    tx.orgMembershipProcess.findMany.mockReset()
        .mockResolvedValueOnce([{ id: 4, orgMembershipId: 2 }])
        .mockResolvedValueOnce([{ id: 4, status: 'ACTIVE', paymentReversedAt: REVERSED_AT, bgClearedAt: CLEARED_AT, orgMembership: { householdId: 30 } }]);

    await clearWonDispute(5, 7, 'won');

    expect(tx.orgMembershipProcess.update).toHaveBeenCalledWith({ where: { id: 4 }, data: { paymentReversedAt: null } });
    expect(settleAfterEvent).not.toHaveBeenCalled();
});

describe('refuses, changing nothing', () => {
    const nothingWritten = () => {
        expect(tx.paymentException.updateMany).not.toHaveBeenCalled();
        expect(tx.orderReversal.update).not.toHaveBeenCalled();
        expect(tx.orgMembershipProcess.update).not.toHaveBeenCalled();
        expect(settleAfterEvent).not.toHaveBeenCalled();
    };

    it.each([
        ['a problem that is not a chargeback', { kind: 'REFUND', status: 'OPEN', shopifyOrderId: '9' }, 'Only a chargeback on a store order can be cleared as a won dispute.'],
        ['a chargeback with no order', { kind: 'CHARGEBACK', status: 'OPEN', shopifyOrderId: null }, 'Only a chargeback on a store order can be cleared as a won dispute.'],
        ['a resolved problem', { kind: 'CHARGEBACK', status: 'RESOLVED', shopifyOrderId: '9' }, 'No open payment exception with that ID'],
    ])('%s', async (_label, row, message) => {
        findException.mockResolvedValue(row as never);
        await expect(clearWonDispute(5, 7, 'won')).rejects.toMatchObject({ status: 409, message });
        nothingWritten();
    });

    it('an order first recorded as refunded', async () => {
        tx.orderReversal.findUnique.mockResolvedValue({ kind: 'REFUND', clearedAt: null });
        await expect(clearWonDispute(5, 7, 'won')).rejects.toMatchObject({ status: 409, message: 'This order was refunded or cancelled; only a dispute can be cleared.' });
        nothingWritten();
    });

    it('a dispute the store does not show returned', async () => {
        jest.mocked(orderDisputesReturned).mockResolvedValue(false);
        await expect(clearWonDispute(5, 7, 'won')).rejects.toMatchObject({ status: 409 });
        expect(tx.paymentException.count).not.toHaveBeenCalled();
        nothingWritten();
    });

    it('a store whose payment records are not connected', async () => {
        jest.mocked(orderDisputesReturned).mockResolvedValue(null);
        await expect(clearWonDispute(5, 7, 'won')).rejects.toMatchObject({ status: 503 });
        nothingWritten();
    });

    it('an order the store shows refunded after the dispute', async () => {
        jest.mocked(readLiveReversal).mockResolvedValue('REFUND');
        await expect(clearWonDispute(5, 7, 'won')).rejects.toMatchObject({ status: 409 });
        expect(readLiveReversal).toHaveBeenCalledWith('9');
        nothingWritten();
    });

    it('a store that cannot be asked about the order', async () => {
        jest.mocked(readLiveReversal).mockRejectedValue(new Error('down'));
        await expect(clearWonDispute(5, 7, 'won')).rejects.toMatchObject({ status: 503 });
        nothingWritten();
    });

    it('an order with an open refund or cancellation problem', async () => {
        tx.paymentException.count.mockResolvedValue(1);
        await expect(clearWonDispute(5, 7, 'won')).rejects.toMatchObject({ status: 409 });
        nothingWritten();
    });

    it('a payment recorded on the order after it was read', async () => {
        tx.orgMembershipProcess.count.mockResolvedValue(1);
        await expect(clearWonDispute(5, 7, 'won')).rejects.toMatchObject({ status: 409 });
        nothingWritten();
    });

    it('a problem another Board member resolved meanwhile', async () => {
        tx.paymentException.updateMany.mockResolvedValue({ count: 0 });
        await expect(clearWonDispute(5, 7, 'won')).rejects.toMatchObject({ status: 409, message: 'No open payment exception with that ID' });
        expect(tx.orderReversal.update).not.toHaveBeenCalled();
    });
});
