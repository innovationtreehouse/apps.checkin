/**
 * @jest-environment node
 *
 * Refusals that must write nothing: an incomplete answer to the Board, a household archived
 * meanwhile, an unknown decision, and revoking what is already revoked.
 */
const mockDb = {
    trustedAdult: { findUnique: jest.fn() },
    trustedAdultReview: { findUnique: jest.fn() },
    person: { findFirst: jest.fn(), findUnique: jest.fn() },
    household: { count: jest.fn() },
    $transaction: jest.fn(),
};
const tx = {
    $queryRaw: jest.fn(),
    trustedAdultReview: { findFirst: jest.fn(), findMany: jest.fn(), findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    person: { findUnique: jest.fn() },
    auditLog: { create: jest.fn() },
    emailOutbox: { create: jest.fn() },
};
jest.mock('@/lib/prisma', () => ({ __esModule: true, get default() { return mockDb; } }));

import { ARCHIVED_HOUSEHOLD_REFUSAL } from '@/lib/household/archiveGuard';
import { answerInfoRequest, decideReview, revokeReview, type DecideInput } from '@/lib/trusted-adult/service';

const LEAD = 3;
const BOARD_MEMBER = 1;
const REVIEW = 9;
const answer = { trustedAdultName: 'Sam', trustedAdultEmail: 'sam@example.com', familyContext: 'May collect the kids.', reply: 'Mondays.' };

beforeEach(() => {
    jest.clearAllMocks();
    mockDb.$transaction.mockImplementation((fn: (t: typeof tx) => unknown) => fn(tx));
    mockDb.trustedAdult.findUnique.mockResolvedValue({ id: 5, householdId: 20, trustedAdultPersonId: null });
    mockDb.person.findFirst.mockResolvedValue({ id: LEAD });
    mockDb.household.count.mockResolvedValue(1);
});

function expectNothingWritten() {
    expect(tx.trustedAdultReview.update).not.toHaveBeenCalled();
    expect(tx.trustedAdultReview.updateMany).not.toHaveBeenCalled();
    expect(tx.auditLog.create).not.toHaveBeenCalled();
    expect(tx.emailOutbox.create).not.toHaveBeenCalled();
}

describe("answering the Board's question", () => {
    it.each([
        ['a blank name', { trustedAdultName: ' ' }, "The trusted adult's name is required."],
        ['no phone or email', { trustedAdultEmail: ' ' }, 'Enter a phone number or an email for the trusted adult.'],
        ['a malformed email', { trustedAdultEmail: 'not-an-email' }, "That email address doesn't look right."],
        ['no explanation', { familyContext: ' ' }, 'Tell the board what this adult may or may not do.'],
    ])('is refused with %s, saying what is missing', async (_what, change, message) => {
        await expect(answerInfoRequest(5, LEAD, { ...answer, ...change })).rejects.toMatchObject({ code: 'bad_input', message });
        expect(mockDb.$transaction).not.toHaveBeenCalled();
    });

    it('is refused when the household is archived after the first check', async () => {
        tx.$queryRaw.mockResolvedValue([{ archivedAt: new Date() }]);

        await expect(answerInfoRequest(5, LEAD, answer)).rejects.toMatchObject({ code: 'wrong_phase', message: ARCHIVED_HOUSEHOLD_REFUSAL });
        expectNothingWritten();
    });
});

it('a decision the Board cannot make is refused', async () => {
    await expect(decideReview(REVIEW, BOARD_MEMBER, { decision: 'POSTPONE' as DecideInput['decision'] })).rejects.toMatchObject({ code: 'bad_input' });
    expect(mockDb.$transaction).not.toHaveBeenCalled();
});

it('revoking an adult with nothing left to revoke is refused, and emails nobody', async () => {
    const review = {
        id: REVIEW, trustedAdultId: 5, status: 'REVOKED', proposedEmail: null, proposedPhone: null,
        trustedAdult: { householdId: 20, trustedAdultPersonId: null, trustedAdultName: 'Sam', trustedAdultEmail: 'sam@example.com', trustedAdultPhone: null, trustedAdultPerson: null },
    };
    const actor = { householdId: 10, household: { householdMembers: [{ email: 'board@example.com', phone: null }] } };
    mockDb.trustedAdultReview.findUnique.mockResolvedValue(review);
    mockDb.person.findUnique.mockResolvedValue(actor);
    tx.trustedAdultReview.findUnique.mockResolvedValue(review);
    tx.trustedAdultReview.findMany.mockResolvedValue([]);
    tx.person.findUnique.mockResolvedValue(actor);

    await expect(revokeReview(REVIEW, BOARD_MEMBER)).rejects.toMatchObject({ code: 'wrong_phase', message: expect.stringContaining('already been settled') });
    expectNothingWritten();
});
