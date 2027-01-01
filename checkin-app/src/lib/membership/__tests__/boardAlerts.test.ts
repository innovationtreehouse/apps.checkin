/**
 * @jest-environment node
 */
import { enqueueToList } from '@/lib/emailOutbox';
import type { DbClient } from '@/lib/db-client';
import {
    enqueueBoardPaymentException,
    notifyBoardCheckRejected,
    notifyBoardOfYouthLeads,
    notifyBoardPaidReject,
    notifyBoardSettleStuck,
} from '@/lib/membership/boardAlerts';

jest.mock('@/lib/prisma', () => ({ __esModule: true, default: {} }));
jest.mock('@/lib/emailOutbox', () => ({ enqueueToList: jest.fn(), emailListDecision: jest.fn() }));

const findReview = jest.fn();
const findPeople = jest.fn();
const tx = { orgMembershipProcess: { findUnique: findReview }, person: { findMany: findPeople } } as unknown as DbClient;
const enqueue = jest.mocked(enqueueToList);
const yearsAgo = (n: number) => new Date(Date.UTC(new Date().getUTCFullYear() - n, 0, 1));

beforeEach(() => {
    jest.clearAllMocks();
    let id = 100;
    enqueue.mockImplementation(async () => id++);
});

describe('the Board alerts write through the transaction they are given', () => {
    it('writes the paid-reject and stuck-settle emails and returns their ids', async () => {
        await expect(notifyBoardPaidReject(tx, 318)).resolves.toEqual([100]);
        await expect(notifyBoardSettleStuck(tx, 319)).resolves.toEqual([101]);
        expect(enqueue).toHaveBeenNthCalledWith(1, tx, 'board', 'board.paidReject', { processId: '318', actionLink: expect.stringMatching(/\/membership-ops\/applications$/) });
        expect(enqueue).toHaveBeenNthCalledWith(2, tx, 'board', 'board.bgSettleStuck', { processId: '319', actionLink: expect.stringMatching(/\/system-status\/health$/) });
    });

    it('writes a critical payment problem and nothing for a warning', async () => {
        await expect(enqueueBoardPaymentException(tx, 'DENIED_HOUSEHOLD_ACTIVITY', 'CRITICAL', 12)).resolves.toEqual([100]);
        await expect(enqueueBoardPaymentException(tx, 'REFUND', 'WARN', 13)).resolves.toEqual([]);
        expect(enqueue).toHaveBeenCalledTimes(1);
        expect(enqueue).toHaveBeenCalledWith(tx, 'board', 'board.paymentException', expect.objectContaining({ kind: 'DENIED_HOUSEHOLD_ACTIVITY', exceptionId: '12' }));
    });

    it('describes an amount mismatch as items or seats the order does not pay for, not a fee it falls short of', async () => {
        await enqueueBoardPaymentException(tx, 'AMOUNT_MISMATCH', 'CRITICAL', 14);
        const { blurb } = enqueue.mock.calls[0][3] as { blurb: string };
        expect(blurb).toMatch(/seats/);
        expect(blurb).not.toMatch(/fee/);
    });
});

describe('notifyBoardCheckRejected', () => {
    it.each([
        ['waiting', 'board.checkRejected'],
        ['split', 'board.checkSplit'],
        ['decided', 'board.checkRejectedTwice'],
    ] as const)('writes the %s email naming the person, their household and the review', async (state, template) => {
        findReview.mockResolvedValue({ subjectPerson: { name: 'Alex Rivera', household: { name: 'Rivera' } } });
        await expect(notifyBoardCheckRejected(tx, 41, state)).resolves.toEqual([100]);
        expect(findReview).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 41 } }));
        expect(enqueue).toHaveBeenCalledWith(tx, 'board', template, {
            personName: 'Alex Rivera',
            householdName: 'Rivera',
            reviewId: '41',
            actionLink: expect.stringMatching(/\/membership-ops\/applications$/),
        });
    });

    it('writes nothing for a review that names nobody', async () => {
        findReview.mockResolvedValue({ subjectPerson: null });
        await expect(notifyBoardCheckRejected(tx, 43, 'waiting')).resolves.toEqual([]);
        expect(enqueue).not.toHaveBeenCalled();
    });
});

describe('notifyBoardOfYouthLeads', () => {
    it('writes the email about a lead whose saved date shows them under 18', async () => {
        findPeople.mockResolvedValue([{ name: 'Sam Lee', dateOfBirth: yearsAgo(15), household: { id: 9, name: 'Lee' } }]);
        await expect(notifyBoardOfYouthLeads(tx, [{ id: 7, dateOfBirth: null }])).resolves.toEqual([100]);
        expect(findPeople.mock.calls[0][0].where).toStrictEqual({ id: { in: [7] }, isHouseholdLead: true });
        expect(enqueue).toHaveBeenCalledWith(tx, 'board', 'board.youthHouseholdLead', {
            personName: 'Sam Lee',
            householdName: 'Lee',
            actionLink: expect.stringMatching(/\/membership-ops\/households\/9$/),
        });
    });

    it('writes nothing for a lead who was already under 18 before the save', async () => {
        await expect(notifyBoardOfYouthLeads(tx, [{ id: 7, dateOfBirth: yearsAgo(15) }])).resolves.toEqual([]);
        expect(findPeople).not.toHaveBeenCalled();
        expect(enqueue).not.toHaveBeenCalled();
    });

    it('writes nothing when the saved date shows an adult', async () => {
        findPeople.mockResolvedValue([{ name: 'Sam Lee', dateOfBirth: yearsAgo(30), household: { id: 9, name: 'Lee' } }]);
        await expect(notifyBoardOfYouthLeads(tx, [{ id: 7, dateOfBirth: null }])).resolves.toEqual([]);
        expect(enqueue).not.toHaveBeenCalled();
    });
});
