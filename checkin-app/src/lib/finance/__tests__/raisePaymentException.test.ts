/**
 * @jest-environment node
 */
/**
 * raisePaymentException writes the problem row and the Board email it owes in one
 * transaction, and sends the email only after that transaction commits.
 */
const tx = {
    paymentException: { findFirst: jest.fn(), create: jest.fn() },
};
const transaction = jest.fn();

jest.mock('@/lib/prisma', () => ({ __esModule: true, default: { $transaction: (fn: (t: typeof tx) => unknown) => transaction(fn) } }));
jest.mock('@/lib/membership/boardAlerts', () => ({ enqueueBoardPaymentException: jest.fn() }));
jest.mock('@/lib/emailOutbox', () => ({ deliverOutbox: jest.fn() }));

import { raisePaymentException } from '@/lib/finance/reconcile/exceptions';
import { enqueueBoardPaymentException } from '@/lib/membership/boardAlerts';
import { deliverOutbox } from '@/lib/emailOutbox';

const enqueue = jest.mocked(enqueueBoardPaymentException);
const deliver = jest.mocked(deliverOutbox);

beforeEach(() => {
    jest.clearAllMocks();
    transaction.mockImplementation((fn: (t: typeof tx) => unknown) => fn(tx));
    tx.paymentException.findFirst.mockResolvedValue(null);
    tx.paymentException.create.mockResolvedValue({ id: 21 });
    enqueue.mockResolvedValue([90]);
});

describe('raisePaymentException', () => {
    it('writes the row and its Board email in one transaction, then sends the email', async () => {
        await raisePaymentException('CHARGEBACK', { shopifyOrderId: '500' });
        expect(tx.paymentException.create).toHaveBeenCalledWith({ data: expect.objectContaining({ kind: 'CHARGEBACK', severity: 'CRITICAL', shopifyOrderId: '500' }) });
        expect(enqueue).toHaveBeenCalledWith(tx, 'CHARGEBACK', 'CRITICAL', 21);
        expect(deliver).toHaveBeenCalledWith([90]);
    });

    it('sends nothing when the transaction rolls back', async () => {
        transaction.mockImplementationOnce(async (fn: (t: typeof tx) => unknown) => {
            await fn(tx);
            throw new Error('commit failed');
        });
        await expect(raisePaymentException('CHARGEBACK', { shopifyOrderId: '501' })).rejects.toThrow('commit failed');
        expect(enqueue).toHaveBeenCalledWith(tx, 'CHARGEBACK', 'CRITICAL', 21);
        expect(deliver).not.toHaveBeenCalled();
    });

    it('leaves the email to the run that won a unique-index race', async () => {
        tx.paymentException.create.mockRejectedValue(Object.assign(new Error('unique'), { code: 'P2002' }));
        await expect(raisePaymentException('CHARGEBACK', { shopifyOrderId: '502' })).resolves.toBeUndefined();
        expect(enqueue).not.toHaveBeenCalled();
        expect(deliver).not.toHaveBeenCalled();
    });

    it('writes no email for a problem that needs none', async () => {
        tx.paymentException.findFirst.mockResolvedValue({ id: 22, status: 'OPEN', severity: 'WARN', evidence: null });
        enqueue.mockResolvedValue([]);
        await raisePaymentException('REFUND', { shopifyOrderId: '503' });
        expect(enqueue).not.toHaveBeenCalled();
        expect(deliver).toHaveBeenCalledWith([]);
    });
});
