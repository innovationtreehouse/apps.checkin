/**
 * @jest-environment node
 */
import { enqueueToList, enqueueToPerson } from '@/lib/emailOutbox';
import type { DbClient } from '@/lib/db-client';
import {
    enqueueBoardPaymentException,
    notifyBoardCheckRejected,
    notifyBoardOfYouthLeads,
    notifyBoardPaidReject,
    notifyBoardSettleStuck,
} from '@/lib/membership/boardAlerts';

jest.mock('@/lib/prisma', () => ({ __esModule: true, default: {} }));
jest.mock('@/lib/emailOutbox', () => ({ enqueueToList: jest.fn(), enqueueToPerson: jest.fn(), emailListDecision: jest.fn() }));

const findReview = jest.fn();
const findPeople = jest.fn();
const tx = { orgMembershipProcess: { findUnique: findReview }, person: { findMany: findPeople } } as unknown as DbClient;
const enqueue = jest.mocked(enqueueToList);
const yearsAgo = (n: number) => new Date(Date.UTC(new Date().getUTCFullYear() - n, 0, 1));

beforeEach(() => {
    jest.clearAllMocks();
    let id = 100;
    enqueue.mockImplementation(async () => id++);
    jest.mocked(enqueueToPerson).mockImplementation(async () => id++);
    findPeople.mockResolvedValue([]);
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
    const review = (requestedForHouseholdId: number | null) => ({ requestedForHouseholdId, subjectPerson: { name: 'Alex Rivera', householdId: 7, household: { name: 'Rivera' } } });
    const BOARD = [{ id: 1, householdId: 7 }, { id: 2, householdId: 8 }, { id: 3, householdId: 9 }];

    it.each([
        ["the person's household", null, [2, 3]],
        ['either household, when another one asked for the check', 8, [3]],
    ])('writes to each Board member outside %s, and not to the list, when one lives there', async (_which, requestedFor, recipients) => {
        findReview.mockResolvedValue(review(requestedFor));
        findPeople.mockResolvedValue(BOARD);
        await expect(notifyBoardCheckRejected(tx, 41, 'waiting')).resolves.toHaveLength(recipients.length);
        expect(enqueue).not.toHaveBeenCalled();
        const notices = jest.mocked(enqueueToPerson).mock.calls.map(([, notice]) => notice);
        expect(notices.map((n) => n.personId)).toEqual(recipients);
        expect(notices[0]).toMatchObject({ key: 'board.checkRejected', change: 'background-check review #41' });
        expect(new Set(notices.map((n) => n.idempotencyKey)).size).toBe(recipients.length);
    });

    it('writes to the list when no Board member lives there', async () => {
        findReview.mockResolvedValue(review(7));
        findPeople.mockResolvedValue(BOARD.slice(1));
        await expect(notifyBoardCheckRejected(tx, 41, 'split')).resolves.toEqual([100]);
        expect(enqueue).toHaveBeenCalledWith(tx, 'board', 'board.checkSplit', expect.anything());
        expect(enqueueToPerson).not.toHaveBeenCalled();
    });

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
