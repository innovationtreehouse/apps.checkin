/**
 * @jest-environment node
 */
/**
 * raiseMembershipPaymentOutcome for a payment on a BLOCKED application: the problem
 * is raised under the process lock, and not at all once the application has
 * activated on that order. Also a payment on an order that carries no membership.
 */
const tx = {
    $queryRaw: jest.fn(),
    orgMembershipProcess: { findUnique: jest.fn() },
};

const transaction = jest.fn();
jest.mock('@/lib/prisma', () => ({ __esModule: true, default: { $transaction: (fn: (t: typeof tx) => unknown) => transaction(fn) } }));
jest.mock('@/lib/finance/reconcile/exceptions', () => ({
    raisePaymentException: jest.fn(),
    recordPaymentException: jest.fn(),
    recordReversal: jest.fn(),
}));
jest.mock('@/lib/membership/boardAlerts', () => ({ enqueueBoardPaymentException: jest.fn() }));
jest.mock('@/lib/emailOutbox', () => ({ deliverOutbox: jest.fn() }));

import { NO_MEMBERSHIP_ITEM, raiseMembershipPaymentOutcome } from '@/lib/finance/reconcile/membership';
import { raisePaymentException, recordPaymentException } from '@/lib/finance/reconcile/exceptions';
import { enqueueBoardPaymentException } from '@/lib/membership/boardAlerts';
import { deliverOutbox } from '@/lib/emailOutbox';

const record = recordPaymentException as jest.Mock;
const notify = enqueueBoardPaymentException as jest.Mock;
const deliver = deliverOutbox as jest.Mock;
const ref = { shopifyOrderId: '1001', processId: 7 };

beforeEach(() => {
    jest.clearAllMocks();
    transaction.mockImplementation((fn: (t: typeof tx) => unknown) => fn(tx));
    record.mockResolvedValue({ kind: 'PAID_WHILE_BLOCKED', severity: 'WARN', exceptionId: 3 });
    notify.mockResolvedValue([]);
});

describe('raiseMembershipPaymentOutcome — paid_while_blocked', () => {
    it('raises and notifies while the application is still blocked', async () => {
        tx.orgMembershipProcess.findUnique.mockResolvedValue({ status: 'BLOCKED', shopifyOrderId: '1001' });
        await raiseMembershipPaymentOutcome('paid_while_blocked', ref);
        expect(tx.$queryRaw).toHaveBeenCalled();
        expect(record).toHaveBeenCalledWith(tx, 'PAID_WHILE_BLOCKED', { ...ref, reason: expect.stringMatching(/paid while its application was blocked/) });
        expect(notify).toHaveBeenCalledWith(tx, 'PAID_WHILE_BLOCKED', 'WARN', 3);
    });

    it('writes the Board email in the raising transaction and sends it after commit', async () => {
        tx.orgMembershipProcess.findUnique.mockResolvedValue({ status: 'BLOCKED', shopifyOrderId: '1001' });
        record.mockResolvedValue({ kind: 'PAID_WHILE_BLOCKED', severity: 'CRITICAL', exceptionId: 4 });
        notify.mockResolvedValue([55]);
        await raiseMembershipPaymentOutcome('paid_while_blocked', ref);
        expect(notify).toHaveBeenCalledWith(tx, 'PAID_WHILE_BLOCKED', 'CRITICAL', 4);
        expect(deliver).toHaveBeenCalledWith([55]);
    });

    it('sends nothing when the raising transaction rolls back', async () => {
        tx.orgMembershipProcess.findUnique.mockResolvedValue({ status: 'BLOCKED', shopifyOrderId: '1001' });
        notify.mockResolvedValue([56]);
        transaction.mockImplementationOnce(async (fn: (t: typeof tx) => unknown) => {
            await fn(tx);
            throw new Error('commit failed');
        });
        await expect(raiseMembershipPaymentOutcome('paid_while_blocked', ref)).rejects.toThrow('commit failed');
        expect(notify).toHaveBeenCalledWith(tx, 'PAID_WHILE_BLOCKED', 'WARN', 3);
        expect(deliver).not.toHaveBeenCalled();
    });

    it('raises nothing once the application is ACTIVE on that order', async () => {
        tx.orgMembershipProcess.findUnique.mockResolvedValue({ status: 'ACTIVE', shopifyOrderId: '1001' });
        await raiseMembershipPaymentOutcome('paid_while_blocked', ref);
        expect(record).not.toHaveBeenCalled();
        expect(notify).not.toHaveBeenCalled();
    });

    it('still raises when the application is ACTIVE on a different order', async () => {
        tx.orgMembershipProcess.findUnique.mockResolvedValue({ status: 'ACTIVE', shopifyOrderId: '2002' });
        await raiseMembershipPaymentOutcome('paid_while_blocked', ref);
        expect(record).toHaveBeenCalled();
    });
});

it('raises an order with no membership on it for the board, naming the application', async () => {
    await raiseMembershipPaymentOutcome('no_item', ref);
    expect(raisePaymentException).toHaveBeenCalledTimes(1);
    expect(raisePaymentException).toHaveBeenCalledWith('NO_ITEM', { ...ref, reason: NO_MEMBERSHIP_ITEM });
});
