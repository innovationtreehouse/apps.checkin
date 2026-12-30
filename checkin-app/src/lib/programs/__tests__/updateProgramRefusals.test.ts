/**
 * @jest-environment node
 *
 * updateProgram: who may edit at all, the leader and date values it refuses, what a
 * move of the start date does to the off-sale date, when a program shows publicly,
 * and the warning an editor gets when Shopify did not take a stock change.
 */
import type { Program } from '@/generated/prisma/client';
import { authorizeProgramEdit, updateProgram } from '@/lib/programs/update';

jest.mock('@/lib/logger', () => ({ logger: { error: jest.fn(), warn: jest.fn() } }));
jest.mock('@/lib/programAnnounce', () => ({ maybeAnnounceOnOpen: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/lib/shopify/stock', () => ({
    STOCK_BOOKKEEPING_RESET: {},
    adjustProgramInventory: jest.fn(),
    setProgramInventory: jest.fn(),
    syncProgramPrice: jest.fn(),
}));
jest.mock('@/lib/program/capacity', () => ({ countStockTakenSeats: jest.fn().mockResolvedValue(0) }));
jest.mock('@/lib/emailRecipients', () => ({ emailList: jest.fn() }));
jest.mock('@/lib/household/archiveGuard', () => ({ lockLiveHouseholdsOf: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/lib/changeNotices', () => ({ enqueueLeaderChange: jest.fn().mockResolvedValue([]) }));
jest.mock('@/lib/appSettings', () => ({ orgToday: jest.fn().mockResolvedValue(new Date('2099-06-01T00:00:00Z')) }));

type Patch = Parameters<typeof updateProgram>[1];

const program = {
    id: 5, name: 'Robotics', leadMentorId: 7, phase: 'UPCOMING', enrollmentStatus: 'OPEN',
    startAt: new Date('2099-10-01'), endAt: new Date('2099-12-01'), appliesToYear: 2099,
    offSaleAt: null, saleEndedAt: null, productHiddenAt: null,
    minAge: null, maxAge: null, maxParticipants: 10,
    orgMemberOnly: false, publiclyVisible: false,
    orgMemberPriceCents: 4000, nonOrgMemberPriceCents: 5000, shopifyVariantId: 'gid://variant/1',
} as unknown as Program;

let mockRow: Program = program;
const mockTx = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    program: {
        findUnique: jest.fn(() => Promise.resolve(mockRow)),
        update: jest.fn(({ data }: { data: Partial<Program> }) => Promise.resolve({ ...mockRow, ...data })),
    },
    auditLog: { create: jest.fn().mockResolvedValue({ id: 1 }) },
    programParticipant: { count: jest.fn().mockResolvedValue(0), findMany: jest.fn().mockResolvedValue([]) },
};
const mockPerson = jest.fn();

jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        $transaction: (fn: (t: unknown) => unknown) => fn(mockTx),
        program: { findUnique: () => Promise.resolve(mockRow) },
        person: { findUnique: (...a: unknown[]) => mockPerson(...a) },
        boardSettings: { findUnique: jest.fn().mockResolvedValue({ orgMembershipYearBoundary: new Date('2000-09-01T00:00:00Z') }) },
    },
}));

const stock = jest.requireMock('@/lib/shopify/stock');
const board = { id: 1, isSysadmin: false, isBoardMember: true };
const lead = { id: 7, isSysadmin: false, isBoardMember: false };

const save = (patch: Patch, over: Partial<Program> = {}, actor = board) => {
    mockRow = { ...program, ...over };
    return updateProgram(mockRow, patch, actor);
};
const written = () => mockTx.program.update.mock.calls[0][0].data;

beforeEach(() => {
    jest.clearAllMocks();
    mockRow = program;
    stock.adjustProgramInventory.mockResolvedValue(true);
    stock.setProgramInventory.mockResolvedValue(true);
});

describe('who may edit a program', () => {
    it.each([
        ['its leader', lead],
        ['the Board', board],
        ['a sysadmin', { id: 2, isSysadmin: true, isBoardMember: false }],
    ])('admits %s', async (_label, actor) => {
        expect(await authorizeProgramEdit(5, actor)).toMatchObject({ ok: true, program: { id: 5 } });
    });

    it('refuses anyone else', async () => {
        expect(await authorizeProgramEdit(5, { id: 8, isSysadmin: false, isBoardMember: false })).toMatchObject({ ok: false, refusal: 'forbidden' });
    });
});

describe('a save that is refused writes nothing', () => {
    it.each<[string, unknown, object | null, RegExp]>([
        ['no leader', null, null, /Leader is required/],
        ['a leader id that is not a number', 'abc', null, /Invalid Program Leader/],
        ['a leader who does not exist', 9, null, /Leader not found/],
        ['a leader under 23', 9, { dateOfBirth: new Date('2080-01-01'), isDeclaredAdult: false, householdId: 3, email: 'l@example.com' }, /at least 23/],
    ])('for %s', async (_label, leadMentorId, found, message) => {
        mockPerson.mockResolvedValue(found);
        const result = await save({ leadMentorId } as Patch);
        expect(result).toMatchObject({ ok: false, refusal: 'invalid', message: expect.stringMatching(message) });
        expect(mockTx.program.update).not.toHaveBeenCalled();
    });

    it.each<[string, unknown, RegExp]>([
        ['a blank start date', { startAt: '' }, /Start date is required/],
        ['a blank end date', { endAt: null }, /End date is required/],
        ['a public-visibility value that is not true or false', { publiclyVisible: 'yes' }, /publiclyVisible must be a boolean/],
    ])('for %s', async (_label, patch, message) => {
        expect(await save(patch as Patch)).toMatchObject({ ok: false, refusal: 'invalid', message: expect.stringMatching(message) });
        expect(mockTx.program.update).not.toHaveBeenCalled();
    });

    it('for publishing a program that is already running', async () => {
        const result = await save({ phase: 'UPCOMING' }, { phase: 'RUNNING' });
        expect(result).toMatchObject({ ok: false, refusal: 'conflict', message: expect.stringContaining('already running') });
        expect(mockTx.program.update).not.toHaveBeenCalled();
    });
});

describe('moving the start date', () => {
    it.each([
        ['none is set', null],
        ['it equals the start date', new Date('2099-10-01')],
    ])('moves the off-sale date with it when %s, for a leader too', async (_label, offSaleAt) => {
        expect((await save({ startAt: '2099-10-15' }, { offSaleAt }, lead)).ok).toBe(true);
        expect(written()).toMatchObject({ startAt: new Date('2099-10-15'), offSaleAt: new Date('2099-10-15') });
    });

    it('leaves an off-sale date set apart from the start', async () => {
        expect((await save({ startAt: '2099-10-15' }, { offSaleAt: new Date('2099-09-20') })).ok).toBe(true);
        expect(written()).not.toHaveProperty('offSaleAt');
    });
});

describe('showing a members-only program publicly', () => {
    it('is stored for a members-only program', async () => {
        await save({ publiclyVisible: true }, { orgMemberOnly: true });
        expect(written()).toMatchObject({ publiclyVisible: true });
    });

    it('is kept when only the members-only setting is resent', async () => {
        await save({ orgMemberOnly: true }, { orgMemberOnly: true, publiclyVisible: true });
        expect(written()).toMatchObject({ orgMemberOnly: true, publiclyVisible: true });
    });

    it('is cleared when the program opens to everyone', async () => {
        await save({ orgMemberOnly: false, nonOrgMemberPrice: '50' }, { orgMemberOnly: true, publiclyVisible: true });
        expect(written()).toMatchObject({ orgMemberOnly: false, publiclyVisible: false });
    });
});

describe('when Shopify does not take the stock change, the save stands and the editor is warned', () => {
    it('after a capacity change', async () => {
        stock.adjustProgramInventory.mockResolvedValue(false);
        const result = await save({ maxParticipants: 12 });
        expect(result).toMatchObject({ ok: true, program: { maxParticipants: 12 }, warning: expect.stringMatching(/inventory adjustment failed.*Link Status/) });
    });

    it('after the Board reopens an ended sale', async () => {
        stock.setProgramInventory.mockResolvedValue(false);
        const result = await save({ offSaleAt: '2099-09-01' }, { enrollmentStatus: 'CLOSED', offSaleAt: new Date('2099-05-01'), saleEndedAt: new Date('2099-05-01') });
        expect(result).toMatchObject({ ok: true, program: { saleEndedAt: null }, warning: expect.stringMatching(/setting the Shopify inventory failed.*Link Status/) });
    });
});
