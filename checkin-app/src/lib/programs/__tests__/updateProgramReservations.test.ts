/**
 * @jest-environment node
 *
 * updateProgram's reservation settings: the switch, the deadline and the ongoing
 * checkbox are the Board's; the reminder schedule is also the leader's. Switching
 * off waits for every reservation to clear, a deadline move warns before it saves,
 * and a run taking reservations opens only once its schedule is saved.
 */
import type { Program } from '@/generated/prisma/client';
import { updateProgram } from '@/lib/programs/update';
import { REMINDERS_FIRST } from '@/lib/programs/reservationRules';

jest.mock('@/lib/logger', () => ({ logger: { error: jest.fn(), warn: jest.fn() } }));
jest.mock('@/lib/programAnnounce', () => ({ maybeAnnounceOnOpen: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/lib/shopify/stock', () => ({ STOCK_BOOKKEEPING_RESET: {} }));
jest.mock('@/lib/emailRecipients', () => ({ emailList: jest.fn() }));
jest.mock('@/lib/conflictOfInterest', () => ({ hasHouseholdConflict: jest.fn().mockResolvedValue(false) }));
jest.mock('@/lib/household/archiveGuard', () => ({ lockLiveHouseholdsOf: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/lib/changeNotices', () => ({
    enqueueLeaderChange: jest.fn().mockResolvedValue([]),
    enqueueNewProgramLeader: jest.fn().mockResolvedValue([]),
    enqueueRoleChanges: jest.fn().mockResolvedValue([]),
    enqueueCoreVolunteerChange: jest.fn().mockResolvedValue(0),
}));
jest.mock('@/lib/appSettings', () => ({ orgToday: jest.fn().mockResolvedValue(new Date('2099-09-10T00:00:00Z')) }));

const run = {
    id: 5, name: 'Robotics', leadMentorId: 7, phase: 'PLANNING', enrollmentStatus: 'CLOSED',
    startAt: new Date('2099-10-01'), endAt: new Date('2099-12-01'), appliesToYear: 2099,
    offSaleAt: null, saleEndedAt: null, productHiddenAt: null,
    minAge: null, maxAge: null, maxParticipants: 10,
    orgMemberOnly: false, publiclyVisible: false,
    orgMemberPriceCents: null, nonOrgMemberPriceCents: null, shopifyVariantId: null,
    reservationsEnabled: true, ongoing: false,
    confirmationDeadline: new Date('2099-09-20T00:00:00Z'),
    confirmationReminderDays: [14, 3], confirmationRemindersSetAt: null, confirmationRemindersSent: [],
} as unknown as Program;

const tx = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    program: {
        findUnique: jest.fn().mockResolvedValue(run),
        update: jest.fn(({ data }: { data: Partial<Program> }) => Promise.resolve({ ...run, ...data })),
    },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
    programParticipant: { count: jest.fn().mockResolvedValue(0) },
};

jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        $transaction: (fn: (t: unknown) => unknown) => fn(tx),
        auditLog: { create: jest.fn().mockResolvedValue({}) },
        programParticipant: { findMany: jest.fn().mockResolvedValue([]) },
        event: { count: jest.fn().mockResolvedValue(1) },
    },
}));

const board = { id: 1, isSysadmin: false, isBoardMember: true };
const leader = { id: 7, isSysadmin: false, isBoardMember: false };

beforeEach(() => {
    jest.clearAllMocks();
    tx.program.findUnique.mockResolvedValue(run);
    tx.programParticipant.count.mockResolvedValue(0);
});

const written = () => tx.program.update.mock.calls[0][0].data;

describe('who changes what', () => {
    it.each([
        [{ reservationsEnabled: false }],
        [{ ongoing: true }],
        [{ confirmationDeadline: '2099-09-30' }],
    ])('refuses a leader changing %p', async (patch) => {
        expect(await updateProgram(run, patch, leader)).toMatchObject({ ok: false, refusal: 'forbidden' });
    });

    it('accepts a leader resending the Board fields unchanged', async () => {
        const result = await updateProgram(run, { reservationsEnabled: true, ongoing: false, confirmationDeadline: '2099-09-20' }, leader);
        expect(result.ok).toBe(true);
    });

    it("saves the leader's schedule, largest first, and clears the reminders sent", async () => {
        expect((await updateProgram(run, { confirmationReminderDays: [3, 7] }, leader)).ok).toBe(true);
        expect(written()).toMatchObject({ confirmationReminderDays: [7, 3], confirmationRemindersSent: [] });
        expect(written().confirmationRemindersSetAt).toBeInstanceOf(Date);
    });

    it('keeps a day sent tonight when the schedule changes the same day, and drops a day the schedule no longer names', async () => {
        const sentToday = { ...run, confirmationDeadline: new Date('2099-09-24T00:00:00Z'), confirmationRemindersSent: [14, 30] } as Program;
        tx.program.findUnique.mockResolvedValue(sentToday);
        expect((await updateProgram(sentToday, { confirmationReminderDays: [14, 7] }, leader)).ok).toBe(true);
        expect(written()).toMatchObject({ confirmationReminderDays: [14, 7], confirmationRemindersSent: [14] });
    });

    it('refuses an empty schedule', async () => {
        expect(await updateProgram(run, { confirmationReminderDays: [] }, leader)).toMatchObject({ ok: false, refusal: 'invalid' });
    });
});

describe('switching reservations off', () => {
    it('refuses with the count while places are reserved', async () => {
        tx.programParticipant.count.mockResolvedValue(2);
        const result = await updateProgram(run, { reservationsEnabled: false }, board);
        expect(result).toMatchObject({ ok: false, refusal: 'conflict' });
        expect(result.ok === false && result.message).toContain('2 places are reserved');
        expect(tx.program.update).not.toHaveBeenCalled();
    });

    it('allows it once none are', async () => {
        expect((await updateProgram(run, { reservationsEnabled: false }, board)).ok).toBe(true);
    });
});

describe('moving the deadline', () => {
    it('asks the editor to confirm that places will be released tonight', async () => {
        tx.programParticipant.count.mockResolvedValue(3);
        const result = await updateProgram(run, { confirmationDeadline: '2099-09-10' }, board);
        expect(result).toMatchObject({ ok: false, refusal: 'acknowledge' });
        expect(result.ok === false && result.message).toContain('3 unconfirmed places will be released tonight.');
    });

    it('saves once confirmed, recording the reminder days already past as sent', async () => {
        tx.programParticipant.count.mockResolvedValue(3);
        const result = await updateProgram(run, { confirmationDeadline: '2099-09-10', acknowledgeDeadlineWarnings: true }, board);
        expect(result.ok).toBe(true);
        expect(written()).toMatchObject({ confirmationRemindersSent: [14, 3] });
    });

    it('keeps a reminder day still ahead, or due today, unsent', async () => {
        const result = await updateProgram(run, { confirmationDeadline: '2099-09-24', acknowledgeDeadlineWarnings: true }, board);
        expect(result.ok).toBe(true);
        expect(written()).toMatchObject({ confirmationRemindersSent: [] });
    });

    it('refuses clearing the deadline while places are reserved', async () => {
        tx.programParticipant.count.mockResolvedValue(1);
        expect(await updateProgram(run, { confirmationDeadline: null }, board)).toMatchObject({ ok: false, refusal: 'conflict' });
    });
});

describe('opening a run that takes reservations', () => {
    it('refuses until the schedule is saved', async () => {
        expect(await updateProgram(run, { enrollmentStatus: 'OPEN' }, board)).toEqual({ ok: false, refusal: 'conflict', message: REMINDERS_FIRST });
        expect(await updateProgram(run, { phase: 'UPCOMING' }, board)).toEqual({ ok: false, refusal: 'conflict', message: REMINDERS_FIRST });
    });

    it('opens once it is saved, in the same save or before', async () => {
        expect((await updateProgram(run, { enrollmentStatus: 'OPEN', confirmationReminderDays: [14] }, board)).ok).toBe(true);
        const saved = { ...run, confirmationRemindersSetAt: new Date() } as Program;
        tx.program.findUnique.mockResolvedValue(saved);
        expect((await updateProgram(saved, { enrollmentStatus: 'OPEN' }, board)).ok).toBe(true);
    });
});
