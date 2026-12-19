/**
 * @jest-environment node
 */
/**
 * recordReversal reads the applications paid on the order, locks them, then takes the
 * order's lock. A payment on the order committed in between sends it round again; one
 * that keeps arriving makes it throw, so its caller sees the reversal was not recorded.
 */
import prisma from '@/lib/prisma';
import { recordReversal } from '@/lib/finance/reconcile/exceptions';

jest.mock('@/lib/prisma', () => {
    const client = {
        orgMembershipProcess: { findMany: jest.fn(), count: jest.fn(), updateMany: jest.fn() },
        orderReversal: { createMany: jest.fn(), updateMany: jest.fn(), findUniqueOrThrow: jest.fn() },
        $queryRaw: jest.fn().mockResolvedValue([]),
        $executeRaw: jest.fn().mockResolvedValue(0),
        $transaction: jest.fn(),
    };
    client.$transaction.mockImplementation((cb: (tx: typeof client) => unknown) => cb(client));
    return { __esModule: true, default: client };
});

const RECORDED_AT = new Date('2026-12-01T00:00:00Z');
const count = jest.mocked(prisma.orgMembershipProcess.count);

beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(prisma.orgMembershipProcess.findMany).mockResolvedValue([]);
    jest.mocked(prisma.orderReversal.findUniqueOrThrow).mockResolvedValue({ shopifyOrderId: '9', kind: 'REFUND', recordedAt: RECORDED_AT, clearedAt: null });
});

test('records the reversal once no payment on the order slipped past its locks', async () => {
    count.mockResolvedValueOnce(1).mockResolvedValueOnce(0);

    await recordReversal('9', 'REFUND');

    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(prisma.orderReversal.createMany).toHaveBeenCalledTimes(1);
    expect(prisma.orgMembershipProcess.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { paymentReversedAt: RECORDED_AT } }));
});

test('throws after three attempts that each found an unlocked payment, recording nothing', async () => {
    count.mockResolvedValue(1);

    await expect(recordReversal('9', 'CHARGEBACK')).rejects.toThrow('Order 9 kept gaining payments while its reversal was recorded.');

    expect(prisma.$transaction).toHaveBeenCalledTimes(3);
    expect(prisma.orderReversal.createMany).not.toHaveBeenCalled();
    expect(prisma.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
});

describe('a row the Board cleared as a won dispute', () => {
    beforeEach(() => count.mockResolvedValue(0));

    it('blocks again on a refund', async () => {
        await recordReversal('9', 'REFUND');

        expect(prisma.orderReversal.updateMany).toHaveBeenCalledWith({
            where: { shopifyOrderId: '9', clearedAt: { not: null } },
            data: { clearedAt: null, kind: 'REFUND', recordedAt: expect.any(Date) },
        });
    });

    it('stays cleared on a further dispute and marks no application', async () => {
        jest.mocked(prisma.orderReversal.findUniqueOrThrow).mockResolvedValue({ shopifyOrderId: '9', kind: 'CHARGEBACK', recordedAt: RECORDED_AT, clearedAt: RECORDED_AT });

        expect(await recordReversal('9', 'CHARGEBACK')).toEqual([]);

        expect(prisma.orderReversal.updateMany).not.toHaveBeenCalled();
        expect(prisma.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
    });
});
