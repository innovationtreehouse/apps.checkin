/**
 * @jest-environment node
 *
 * A settle that fails after its event marks the application stuck and writes the Board's
 * email in the same transaction, so a mark that rolls back leaves no email to send.
 */
import prisma from '@/lib/prisma';
import { deliverOutbox } from '@/lib/emailOutbox';
import { notifyBoardSettleStuck } from '@/lib/membership/boardAlerts';
import { settleAfterEvent } from '@/lib/membership/settleHouseholdBg';

jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: { orgMembershipProcess: { findFirst: jest.fn() }, $transaction: jest.fn() },
}));
jest.mock('@/lib/emailOutbox', () => ({ deliverOutbox: jest.fn() }));
jest.mock('@/lib/membership/boardAlerts', () => ({ notifyBoardSettleStuck: jest.fn(), notifyBoardPaidReject: jest.fn() }));
jest.mock('@/lib/logger', () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() }, logBackendError: jest.fn() }));

const findFirst = prisma.orgMembershipProcess.findFirst as jest.Mock;
const transaction = prisma.$transaction as jest.Mock;
const tx = { orgMembershipProcess: { updateMany: jest.fn(), update: jest.fn() } };

beforeEach(() => {
    jest.clearAllMocks();
    // The settle's own read fails; the stuck mark's read finds the open application.
    findFirst.mockRejectedValueOnce(new Error('db blip')).mockResolvedValue({ id: 5 });
    tx.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });
    jest.mocked(notifyBoardSettleStuck).mockResolvedValue([61]);
});

it('marks the application stuck and writes the Board email in one transaction, then sends it', async () => {
    transaction.mockImplementation((fn: (t: unknown) => unknown) => fn(tx));

    await expect(settleAfterEvent(10, 'payment')).resolves.toEqual([]);

    expect(tx.orgMembershipProcess.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 5, bgSettleFailedAt: null } }));
    expect(notifyBoardSettleStuck).toHaveBeenCalledWith(tx, 5);
    expect(deliverOutbox).toHaveBeenCalledWith([61]);
});

it('writes no email for an application already stuck', async () => {
    transaction.mockImplementation((fn: (t: unknown) => unknown) => fn(tx));
    tx.orgMembershipProcess.updateMany.mockResolvedValue({ count: 0 });

    await settleAfterEvent(10, 'payment');

    expect(notifyBoardSettleStuck).not.toHaveBeenCalled();
    expect(deliverOutbox).toHaveBeenCalledWith([]);
});

it('sends nothing when the stuck mark rolls back', async () => {
    transaction.mockImplementation(async (fn: (t: unknown) => unknown) => {
        await fn(tx);
        throw new Error('commit failed');
    });

    await expect(settleAfterEvent(10, 'payment')).resolves.toEqual([]);

    expect(notifyBoardSettleStuck).toHaveBeenCalledWith(tx, 5);
    expect(deliverOutbox).not.toHaveBeenCalled();
});
