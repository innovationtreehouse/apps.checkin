/**
 * @jest-environment node
 *
 * An age-bound edit that leaves an enrolled person outside the program's ages writes
 * the Board's email in the edit's transaction, and sends it only after that commits.
 */
import type { Program } from '@/generated/prisma/client';
import { updateProgram } from '@/lib/programs/update';
import { deliverOutbox, enqueueToList } from '@/lib/emailOutbox';

jest.mock('@/lib/logger', () => ({ logger: { error: jest.fn(), warn: jest.fn() } }));
jest.mock('@/lib/programAnnounce', () => ({ maybeAnnounceOnOpen: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/lib/shopify/stock', () => ({
    STOCK_BOOKKEEPING_RESET: {},
    adjustProgramInventory: jest.fn().mockResolvedValue(true),
    setProgramInventory: jest.fn().mockResolvedValue(true),
    syncProgramPrice: jest.fn().mockResolvedValue(true),
}));
jest.mock('@/lib/program/capacity', () => ({ countStockTakenSeats: jest.fn().mockResolvedValue(0) }));
jest.mock('@/lib/emailRecipients', () => ({ emailList: jest.fn() }));
jest.mock('@/lib/emailOutbox', () => ({ enqueueToList: jest.fn(), deliverOutbox: jest.fn() }));
jest.mock('@/lib/changeNotices', () => ({
    enqueueLeaderChange: jest.fn().mockResolvedValue([]),
    enqueueNewProgramLeader: jest.fn().mockResolvedValue([]),
    enqueueRoleChanges: jest.fn().mockResolvedValue([]),
    enqueueCoreVolunteerChange: jest.fn().mockResolvedValue(0),
}));
jest.mock('@/lib/conflictOfInterest', () => ({ hasHouseholdConflict: jest.fn().mockResolvedValue(false) }));
jest.mock('@/lib/household/archiveGuard', () => ({ lockLiveHouseholdsOf: jest.fn().mockResolvedValue(undefined) }));

const program = {
    id: 5, name: 'Robotics', leadMentorId: 7, phase: 'UPCOMING', enrollmentStatus: 'OPEN',
    startAt: new Date('2099-09-01'), endAt: new Date('2099-12-01'), appliesToYear: 2099,
    offSaleAt: null, saleEndedAt: null, productHiddenAt: null,
    minAge: null, maxAge: null, maxParticipants: 10,
    orgMemberOnly: false, publiclyVisible: false,
    orgMemberPriceCents: 4000, nonOrgMemberPriceCents: 5000, shopifyVariantId: null,
} as unknown as Program;

// Ten at the program's start.
const tenYearOld = { status: 'ACTIVE', person: { name: 'Ten Year Canary', dateOfBirth: new Date(Date.UTC(2089, 0, 1)), isDeclaredAdult: false } };

const tx = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    program: {
        findUnique: jest.fn(() => Promise.resolve(program)),
        update: jest.fn(({ data }: { data: Partial<Program> }) => Promise.resolve({ ...program, ...data })),
    },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
    programParticipant: { count: jest.fn().mockResolvedValue(1), findMany: jest.fn() },
};
const transaction = jest.fn();

jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        $transaction: (fn: (t: unknown) => unknown) => transaction(fn),
        programParticipant: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) },
    },
}));

const enqueue = jest.mocked(enqueueToList);
const deliver = jest.mocked(deliverOutbox);
const actor = { id: 1, isSysadmin: true, isBoardMember: true };

beforeEach(() => {
    jest.clearAllMocks();
    transaction.mockImplementation((fn: (t: unknown) => unknown) => fn(tx));
    tx.programParticipant.findMany.mockResolvedValue([tenYearOld]);
    enqueue.mockResolvedValue(81);
});

describe('the age re-check email', () => {
    it('is written in the edit\'s transaction and sent after it commits', async () => {
        const result = await updateProgram(program, { minAge: 12 }, actor);
        expect(result.ok).toBe(true);
        expect(tx.programParticipant.findMany).toHaveBeenCalled();
        expect(enqueue).toHaveBeenCalledWith(tx, 'board', 'board.programAgeMisfit', expect.objectContaining({
            programName: 'Robotics', count: '1', people: expect.stringContaining('Ten Year Canary'),
        }));
        expect(deliver).toHaveBeenCalledWith([81]);
    });

    it('is not sent when the edit rolls back', async () => {
        transaction.mockImplementationOnce(async (fn: (t: unknown) => unknown) => {
            await fn(tx);
            throw new Error('commit failed');
        });
        await expect(updateProgram(program, { minAge: 12 }, actor)).rejects.toThrow('commit failed');
        expect(enqueue).toHaveBeenCalledWith(tx, 'board', 'board.programAgeMisfit', expect.anything());
        expect(deliver).not.toHaveBeenCalled();
    });

    it('is not written when the ages and start date are unchanged', async () => {
        await updateProgram(program, { name: 'Robotics' }, actor);
        expect(tx.programParticipant.findMany).not.toHaveBeenCalled();
        expect(enqueue).not.toHaveBeenCalled();
        expect(deliver).toHaveBeenCalledWith([]);
    });
});
