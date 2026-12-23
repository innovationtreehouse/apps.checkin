/**
 * @jest-environment node
 *
 * The nightly reservation steps: each household's summary, the scheduled
 * reminders, the release at the deadline and the ongoing-run reminder. Each
 * records its send in the transaction that writes its emails.
 */
import { ServiceError } from '@checkin/component-kit';
import prisma from '@/lib/prisma';
import { deliverOutbox, enqueueTemplated, enqueueToHouseholdLeads, enqueueToList } from '@/lib/emailOutbox';
import { releaseAtDeadline } from '@/lib/programs/reservations';
import { listAddress } from '@/lib/emailRecipients';
import {
    priceText,
    releaseExpiredReservations,
    remindOngoingWithoutNextRun,
    sendReservationReminders,
    sendReservationSummaries,
} from '../reservationSweep';

jest.mock('@/lib/config', () => ({ config: { baseUrl: () => 'https://app.example.org' } }));
jest.mock('@/lib/emailOutbox', () => ({
    deliverOutbox: jest.fn().mockResolvedValue(undefined),
    enqueueTemplated: jest.fn().mockResolvedValue(70),
    enqueueToHouseholdLeads: jest.fn().mockResolvedValue([50]),
    enqueueToList: jest.fn().mockResolvedValue(60),
}));
jest.mock('@/lib/programs/reservations', () => ({ releaseAtDeadline: jest.fn() }));
jest.mock('@/lib/emailRecipients', () => ({ listAddress: jest.fn().mockResolvedValue('board@example.org') }));
const releaseRunsHook = async (_run: unknown, _personId: number, _today: Date, alsoInTx: (t: unknown) => Promise<void>) => alsoInTx(tx);

const tx = {
    reservationNotice: { updateMany: jest.fn() },
    program: { updateMany: jest.fn() },
    programParticipant: { findMany: jest.fn() },
    person: { findUnique: jest.fn() },
};

jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        $transaction: jest.fn((fn: (t: unknown) => unknown) => fn(tx)),
        reservationNotice: { findMany: jest.fn() },
        program: { findMany: jest.fn() },
        programParticipant: { findMany: jest.fn() },
    },
}));

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const TODAY = day('2027-09-01');

const FALL = {
    id: 11, name: 'Robotics — Fall Training 2027', orgMemberOnly: false, appliesToYear: 2027,
    orgMemberPriceCents: 25000, nonOrgMemberPriceCents: 30000, confirmationDeadline: day('2027-09-15'),
};
const SUMMER = { ...FALL, id: 10, name: 'Robotics — Summer 2027', orgMemberPriceCents: null, nonOrgMemberPriceCents: null };

beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => {});
});

/** Makes the next transaction undo its writes to `row` when it rejects, as Postgres does. */
function rollBackOnFailure(row: object) {
    jest.mocked(prisma.$transaction).mockImplementationOnce((async (fn: (t: unknown) => Promise<unknown>) => {
        const before = { ...row };
        try {
            return await fn(tx);
        } catch (err) {
            Object.assign(row, before);
            throw err;
        }
    }) as never);
}

describe('priceText', () => {
    it('reads free when both prices are empty or zero', () => {
        expect(priceText({ orgMemberOnly: false, orgMemberPriceCents: null, nonOrgMemberPriceCents: 0 })).toBe('free');
    });

    it('names each price set', () => {
        expect(priceText(FALL)).toBe('$250.00 for Treehouse Members, $300.00 full price');
    });

    it('reads a zero member price as free', () => {
        expect(priceText({ orgMemberOnly: false, orgMemberPriceCents: 0, nonOrgMemberPriceCents: 5000 })).toBe('free for Treehouse Members, $50.00 full price');
    });

    it('names a members-only price once when the full price repeats it', () => {
        expect(priceText({ orgMemberOnly: true, orgMemberPriceCents: 25000, nonOrgMemberPriceCents: 25000 })).toBe('$250.00 for Treehouse Members');
    });
});

describe('sendReservationSummaries', () => {
    const notice = (id: number, personId: number, programId: number, kind: 'RESERVED' | 'RELEASED', name: string, householdId: number) =>
        ({ id, personId, programId, kind, createdAt: new Date(Date.UTC(2027, 7, 1, 0, id)), person: { name, householdId } });

    it('sends one email per household with a line per person, and stamps every notice read', async () => {
        jest.mocked(prisma.reservationNotice.findMany).mockResolvedValue([
            notice(1, 20, 11, 'RESERVED', 'Alex', 4),
            notice(2, 21, 10, 'RELEASED', 'Sam', 4),
            notice(3, 21, 11, 'RESERVED', 'Sam', 4),
        ] as never);
        jest.mocked(prisma.program.findMany).mockResolvedValue([FALL, SUMMER] as never);
        tx.reservationNotice.updateMany.mockResolvedValue({ count: 3 });

        const result = await sendReservationSummaries();

        expect(tx.reservationNotice.updateMany).toHaveBeenCalledWith({ where: { id: { in: [1, 2, 3] }, sentAt: null }, data: { sentAt: expect.any(Date) } });
        expect(enqueueToHouseholdLeads).toHaveBeenCalledTimes(1);
        const [, householdId, key, ctx] = jest.mocked(enqueueToHouseholdLeads).mock.calls[0];
        expect([householdId, key]).toEqual([4, 'program.reservation.changes']);
        expect(ctx).toEqual({
            changes: expect.stringContaining('Alex: reserved on Robotics — Fall Training 2027 ($250.00 for Treehouse Members, $300.00 full price; confirm by'),
            link: 'https://app.example.org/programs/11',
        });
        expect((ctx as { changes: string }).changes).toContain('Sam: moved from Robotics — Summer 2027 to Robotics — Fall Training 2027');
        expect(deliverOutbox).toHaveBeenCalledWith([50]);
        expect(result).toEqual({ sent: 1, failed: 0 });
    });

    it('counts a household whose summary fails, and still sends the next one', async () => {
        jest.mocked(prisma.reservationNotice.findMany).mockResolvedValue([
            notice(1, 20, 11, 'RESERVED', 'Alex', 4),
            notice(2, 21, 11, 'RESERVED', 'Kim', 5),
        ] as never);
        jest.mocked(prisma.program.findMany).mockResolvedValue([FALL] as never);
        tx.reservationNotice.updateMany.mockResolvedValue({ count: 1 });
        jest.mocked(enqueueToHouseholdLeads).mockRejectedValueOnce(new Error('outbox down'));

        expect(await sendReservationSummaries()).toEqual({ sent: 1, failed: 1 });
        expect(jest.mocked(enqueueToHouseholdLeads).mock.calls.map(([, householdId]) => householdId)).toEqual([4, 5]);
        expect(deliverOutbox).toHaveBeenCalledTimes(1);
    });

    it('stamps notices that net to nothing and sends no email', async () => {
        jest.mocked(prisma.reservationNotice.findMany).mockResolvedValue([
            notice(1, 20, 11, 'RESERVED', 'Alex', 4),
            notice(2, 20, 11, 'RELEASED', 'Alex', 4),
        ] as never);
        jest.mocked(prisma.program.findMany).mockResolvedValue([FALL] as never);
        tx.reservationNotice.updateMany.mockResolvedValue({ count: 2 });

        await sendReservationSummaries();

        expect(tx.reservationNotice.updateMany).toHaveBeenCalled();
        expect(enqueueToHouseholdLeads).not.toHaveBeenCalled();
    });

    it('tells a members-only run that membership must cover its year', async () => {
        jest.mocked(prisma.reservationNotice.findMany).mockResolvedValue([notice(1, 20, 11, 'RESERVED', 'Alex', 4)] as never);
        jest.mocked(prisma.program.findMany).mockResolvedValue([{ ...FALL, orgMemberOnly: true }] as never);
        tx.reservationNotice.updateMany.mockResolvedValue({ count: 1 });

        await sendReservationSummaries();

        expect(jest.mocked(enqueueToHouseholdLeads).mock.calls[0][3]).toMatchObject({ changes: expect.stringContaining('your membership must cover 2027') });
    });

    it('sends nothing for a household another run stamped first', async () => {
        jest.mocked(prisma.reservationNotice.findMany).mockResolvedValue([notice(1, 20, 11, 'RESERVED', 'Alex', 4)] as never);
        jest.mocked(prisma.program.findMany).mockResolvedValue([FALL] as never);
        tx.reservationNotice.updateMany.mockResolvedValue({ count: 0 });

        expect(await sendReservationSummaries()).toEqual({ sent: 0, failed: 0 });
        expect(enqueueToHouseholdLeads).not.toHaveBeenCalled();
    });
});

describe('sendReservationReminders', () => {
    const run = { ...FALL, confirmationReminderDays: [14, 3], confirmationRemindersSent: [] as number[] };

    it('sends the reminder due today to each household holding a reservation, and records the day', async () => {
        jest.mocked(prisma.program.findMany).mockResolvedValue([run] as never);
        tx.program.updateMany.mockResolvedValue({ count: 1 });
        tx.programParticipant.findMany.mockResolvedValue([
            { person: { name: 'Alex', householdId: 4 } },
            { person: { name: 'Sam', householdId: 4 } },
            { person: { name: 'Kim', householdId: 5 } },
        ]);

        const result = await sendReservationReminders(TODAY);

        expect(tx.program.updateMany).toHaveBeenCalledWith({
            where: { id: 11, confirmationDeadline: FALL.confirmationDeadline, NOT: { confirmationRemindersSent: { hasSome: [14] } } },
            data: { confirmationRemindersSent: { push: [14] } },
        });
        expect(jest.mocked(enqueueToHouseholdLeads).mock.calls.map(([, householdId, key, ctx]) => [householdId, key, (ctx as { people: string }).people]))
            .toEqual([[4, 'program.reservation.reminder', 'Alex, Sam'], [5, 'program.reservation.reminder', 'Kim']]);
        expect(jest.mocked(enqueueToHouseholdLeads).mock.calls[0][3]).toMatchObject({ daysLeft: '14', price: '$250.00 for Treehouse Members, $300.00 full price' });
        expect(result.sent).toBe(2);
    });

    it('counts a run whose reminder fails, and still reminds the next run', async () => {
        jest.mocked(prisma.program.findMany).mockResolvedValue([run, { ...run, id: 12, name: 'Woodshop' }] as never);
        tx.program.updateMany.mockRejectedValueOnce(new Error('lock timeout')).mockResolvedValue({ count: 1 });
        tx.programParticipant.findMany.mockResolvedValue([{ person: { name: 'Kim', householdId: 5 } }]);

        expect(await sendReservationReminders(TODAY)).toEqual({ sent: 1, failed: 1 });
        expect(jest.mocked(enqueueToHouseholdLeads).mock.calls.map(([, , , ctx]) => (ctx as { programName: string }).programName)).toEqual(['Woodshop']);
    });

    it('sends nothing before the first scheduled day', async () => {
        jest.mocked(prisma.program.findMany).mockResolvedValue([run] as never);

        await sendReservationReminders(day('2027-08-31'));

        expect(tx.program.updateMany).not.toHaveBeenCalled();
    });

    it('sends a missed day the next night, with the days actually left', async () => {
        jest.mocked(prisma.program.findMany).mockResolvedValue([run] as never);
        tx.program.updateMany.mockResolvedValue({ count: 1 });
        tx.programParticipant.findMany.mockResolvedValue([{ person: { name: 'Kim', householdId: 5 } }]);

        const result = await sendReservationReminders(day('2027-09-02'));

        expect(tx.program.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { confirmationRemindersSent: { push: [14] } } }));
        expect(jest.mocked(enqueueToHouseholdLeads).mock.calls[0][3]).toMatchObject({ daysLeft: '13' });
        expect(result.sent).toBe(1);
    });

    it('sends a reminder already recorded on the run only once, on its day or after', async () => {
        jest.mocked(prisma.program.findMany).mockResolvedValue([{ ...run, confirmationRemindersSent: [14] }] as never);

        await sendReservationReminders(TODAY);
        await sendReservationReminders(day('2027-09-05'));

        expect(tx.program.updateMany).not.toHaveBeenCalled();
    });

    it('sends two missed days as one reminder per household and records both', async () => {
        jest.mocked(prisma.program.findMany).mockResolvedValue([run] as never);
        tx.program.updateMany.mockResolvedValue({ count: 1 });
        tx.programParticipant.findMany.mockResolvedValue([{ person: { name: 'Kim', householdId: 5 } }]);

        const result = await sendReservationReminders(day('2027-09-13'));

        expect(tx.program.updateMany).toHaveBeenCalledTimes(1);
        expect(tx.program.updateMany).toHaveBeenCalledWith({
            where: { id: 11, confirmationDeadline: FALL.confirmationDeadline, NOT: { confirmationRemindersSent: { hasSome: [14, 3] } } },
            data: { confirmationRemindersSent: { push: [14, 3] } },
        });
        expect(enqueueToHouseholdLeads).toHaveBeenCalledTimes(1);
        expect(jest.mocked(enqueueToHouseholdLeads).mock.calls[0][3]).toMatchObject({ daysLeft: '2' });
        expect(result.sent).toBe(1);
    });

    it('records no day when the reminder cannot be written, counts the failure, and sends it the next night', async () => {
        const stored = { ...run };
        jest.mocked(prisma.program.findMany).mockImplementation((async () => [{ ...stored }]) as never);
        tx.program.updateMany.mockImplementation(async ({ data }: { data: { confirmationRemindersSent: { push: number[] } } }) => {
            stored.confirmationRemindersSent = [...stored.confirmationRemindersSent, ...data.confirmationRemindersSent.push];
            return { count: 1 };
        });
        tx.programParticipant.findMany.mockResolvedValue([{ person: { name: 'Kim', householdId: 5 } }]);
        jest.mocked(enqueueToHouseholdLeads).mockRejectedValueOnce(new Error('outbox down'));
        rollBackOnFailure(stored);

        expect(await sendReservationReminders(TODAY)).toEqual({ sent: 0, failed: 1 });
        expect(stored.confirmationRemindersSent).toEqual([]);
        expect(deliverOutbox).not.toHaveBeenCalled();

        expect(await sendReservationReminders(day('2027-09-02'))).toEqual({ sent: 1, failed: 0 });
        expect(stored.confirmationRemindersSent).toEqual([14]);
    });

    it('looks only at runs whose deadline is still ahead', async () => {
        jest.mocked(prisma.program.findMany).mockResolvedValue([]);

        expect(await sendReservationReminders(day('2027-09-15'))).toEqual({ sent: 0, failed: 0 });
        expect(jest.mocked(prisma.program.findMany).mock.calls[0][0]).toMatchObject({ where: { confirmationDeadline: { gt: day('2027-09-15') } } });
        expect(tx.program.updateMany).not.toHaveBeenCalled();
    });

    it('sends nothing when another run recorded the day, or the deadline moved, since the read', async () => {
        jest.mocked(prisma.program.findMany).mockResolvedValue([run] as never);
        tx.program.updateMany.mockResolvedValue({ count: 0 });

        expect(await sendReservationReminders(TODAY)).toEqual({ sent: 0, failed: 0 });
        expect(enqueueToHouseholdLeads).not.toHaveBeenCalled();
    });
});

describe('releaseExpiredReservations', () => {
    const expired = { ...FALL, confirmationDeadline: day('2027-08-31'), leadMentorId: 9 };

    beforeEach(() => {
        jest.mocked(prisma.program.findMany).mockResolvedValue([expired] as never);
        jest.mocked(prisma.programParticipant.findMany).mockResolvedValue([
            { personId: 20, person: { name: 'Alex', householdId: 4 } },
            { personId: 21, person: { name: 'Sam', householdId: 5 } },
        ] as never);
        tx.person.findUnique.mockResolvedValue({ email: 'leader@example.org' });
        jest.mocked(releaseAtDeadline).mockImplementation(releaseRunsHook as never);
    });

    it('releases every unconfirmed place, tells each household in the release, and sends the leader and the Board a summary', async () => {
        const order: string[] = [];
        jest.mocked(releaseAtDeadline).mockImplementation((async (_run: unknown, personId: number, _today: Date, alsoInTx: (t: unknown) => Promise<void>) => {
            await alsoInTx(tx);
            order.push(`released ${personId}`);
        }) as never);
        jest.mocked(enqueueToHouseholdLeads).mockImplementation((async () => { order.push('household email'); return [50]; }) as never);

        const result = await releaseExpiredReservations(TODAY);

        expect(jest.mocked(releaseAtDeadline).mock.calls.map(([, personId, today]) => [personId, today])).toEqual([[20, TODAY], [21, TODAY]]);
        expect(order).toEqual(['household email', 'released 20', 'household email', 'released 21']);
        expect(jest.mocked(enqueueToHouseholdLeads).mock.calls.map(([, householdId, key]) => [householdId, key]))
            .toEqual([[4, 'program.reservation.released'], [5, 'program.reservation.released']]);
        expect(jest.mocked(enqueueToHouseholdLeads).mock.calls[0][3]).toEqual({ programName: FALL.name, people: 'Alex', link: 'https://app.example.org/programs/11' });
        const summary = { programName: FALL.name, count: '2', people: 'Alex\nSam', link: 'https://app.example.org/program-ops/programs/11' };
        expect(enqueueTemplated).toHaveBeenCalledWith(tx, 'program.reservation.releasedSummary', 'leader@example.org', summary, expect.any(String));
        expect(enqueueToList).toHaveBeenCalledWith(tx, 'board', 'program.reservation.releasedSummary', summary);
        expect(result).toEqual({ sent: 4, failed: 0, released: 2 });
    });

    it.each([
        ['the run has no leader', null],
        ['the leader has no email', { email: null }],
    ])('still sends the Board the summary when %s', async (_case, leader) => {
        tx.person.findUnique.mockResolvedValue(leader);

        const result = await releaseExpiredReservations(TODAY);

        expect(enqueueToList).toHaveBeenCalledWith(tx, 'board', 'program.reservation.releasedSummary', expect.objectContaining({ count: '2', people: 'Alex\nSam' }));
        expect(enqueueTemplated).not.toHaveBeenCalled();
        expect(result).toEqual({ sent: 3, failed: 0, released: 2 });
    });

    it('skips a place confirmed, declined or given a later deadline since the read, and counts any other failure', async () => {
        jest.mocked(releaseAtDeadline)
            .mockRejectedValueOnce(new ServiceError(404, 'gone'))
            .mockRejectedValueOnce(new Error('lock timeout'));

        const result = await releaseExpiredReservations(TODAY);

        expect(enqueueToList).not.toHaveBeenCalled();
        expect(result).toEqual({ sent: 0, failed: 1, released: 0 });
    });

    it('keeps the household emails when the summary cannot be written', async () => {
        jest.mocked(enqueueToList).mockRejectedValueOnce(new Error('outbox down'));

        const result = await releaseExpiredReservations(TODAY);

        expect(deliverOutbox).toHaveBeenCalledWith([50]);
        expect(result).toEqual({ sent: 2, failed: 1, released: 2 });
    });
});

describe('remindOngoingWithoutNextRun', () => {
    const now = new Date('2027-08-02T08:00:00Z');
    const ending = { id: 10, name: SUMMER.name, endAt: day('2027-08-31'), ongoingReminderSentAt: null, leadMentor: { email: 'lead@example.org' } };
    const ctx = { programName: SUMMER.name, endDate: expect.any(String), link: 'https://app.example.org/program-ops/programs/10' };

    it('looks for ongoing runs with no next run, ending within 30 days, not reminded this week', async () => {
        jest.mocked(prisma.program.findMany).mockResolvedValue([] as never);

        await remindOngoingWithoutNextRun(day('2027-08-02'), now);

        expect(prisma.program.findMany).toHaveBeenCalledWith(expect.objectContaining({
            where: {
                ongoing: true,
                nextRun: { is: null },
                endAt: { lte: day('2027-09-01') },
                OR: [{ ongoingReminderSentAt: null }, { ongoingReminderSentAt: { lte: new Date('2027-07-26T20:00:00Z') } }],
            },
        }));
    });

    it('sends nothing to anyone when no run is due: a next run exists, ongoing is off, or it is outside the window', async () => {
        jest.mocked(prisma.program.findMany).mockResolvedValue([] as never);

        expect(await remindOngoingWithoutNextRun(day('2027-08-02'), now)).toEqual({ sent: 0, failed: 0 });
        expect(tx.program.updateMany).not.toHaveBeenCalled();
        expect(enqueueToList).not.toHaveBeenCalled();
        expect(enqueueTemplated).not.toHaveBeenCalled();
    });

    it('emails the Board and the run\'s leader once each', async () => {
        jest.mocked(prisma.program.findMany).mockResolvedValue([ending] as never);
        tx.program.updateMany.mockResolvedValue({ count: 1 });

        const result = await remindOngoingWithoutNextRun(day('2027-08-02'), now);

        expect(tx.program.updateMany).toHaveBeenCalledWith({ where: { id: 10, ongoingReminderSentAt: null }, data: { ongoingReminderSentAt: now } });
        expect(enqueueToList).toHaveBeenCalledTimes(1);
        expect(enqueueToList).toHaveBeenCalledWith(tx, 'board', 'program.ongoingNoNextRun', ctx);
        expect(enqueueTemplated).toHaveBeenCalledTimes(1);
        expect(enqueueTemplated).toHaveBeenCalledWith(tx, 'program.ongoingNoNextRun', 'lead@example.org', ctx, expect.stringContaining(SUMMER.name));
        expect(deliverOutbox).toHaveBeenCalledWith([60, 70]);
        expect(result).toEqual({ sent: 2, failed: 0 });
    });

    it('counts a run whose reminder fails, and still reminds the next run', async () => {
        jest.mocked(prisma.program.findMany).mockResolvedValue([ending, { ...ending, id: 12, name: 'Woodshop' }] as never);
        tx.program.updateMany.mockRejectedValueOnce(new Error('lock timeout')).mockResolvedValue({ count: 1 });

        expect(await remindOngoingWithoutNextRun(day('2027-08-02'), now)).toEqual({ sent: 2, failed: 1 });
        expect(jest.mocked(enqueueToList).mock.calls.map(([, , , sent]) => (sent as { programName: string }).programName)).toEqual(['Woodshop']);
    });

    it('sends one copy when the leader\'s address is the Board list\'s', async () => {
        jest.mocked(prisma.program.findMany).mockResolvedValue([{ ...ending, leadMentor: { email: 'Board@Example.org' } }] as never);
        jest.mocked(listAddress).mockResolvedValueOnce('board@example.org');
        tx.program.updateMany.mockResolvedValue({ count: 1 });

        expect(await remindOngoingWithoutNextRun(day('2027-08-02'), now)).toEqual({ sent: 1, failed: 0 });
        expect(enqueueToList).toHaveBeenCalledTimes(1);
        expect(enqueueTemplated).not.toHaveBeenCalled();
    });

    it('sends only the Board\'s copy when the leader has no email', async () => {
        jest.mocked(prisma.program.findMany).mockResolvedValue([{ ...ending, leadMentor: { email: null } }] as never);
        tx.program.updateMany.mockResolvedValue({ count: 1 });

        expect(await remindOngoingWithoutNextRun(day('2027-08-02'), now)).toEqual({ sent: 1, failed: 0 });
        expect(enqueueToList).toHaveBeenCalledTimes(1);
        expect(enqueueTemplated).not.toHaveBeenCalled();
    });

    it('records nothing when the reminder cannot be written, counts the failure, and sends it the next night', async () => {
        const stored: { ongoingReminderSentAt: Date | null } = { ongoingReminderSentAt: null };
        type SentFilter = { ongoingReminderSentAt: null | { lte: Date } };
        const isDue = ({ ongoingReminderSentAt: asked }: SentFilter) => {
            const sent = stored.ongoingReminderSentAt;
            return asked === null ? sent === null : sent !== null && sent <= asked.lte;
        };
        jest.mocked(prisma.program.findMany).mockImplementation((async ({ where }: { where: { OR: SentFilter[] } }) =>
            where.OR.some(isDue) ? [{ ...ending, ...stored }] : []) as never);
        tx.program.updateMany.mockImplementation(async ({ data }: { data: typeof stored }) => {
            Object.assign(stored, data);
            return { count: 1 };
        });
        jest.mocked(enqueueToList).mockRejectedValueOnce(new Error('outbox down'));
        rollBackOnFailure(stored);

        expect(await remindOngoingWithoutNextRun(day('2027-08-02'), now)).toEqual({ sent: 0, failed: 1 });
        expect(stored.ongoingReminderSentAt).toBeNull();
        expect(deliverOutbox).not.toHaveBeenCalled();

        const nextNight = new Date('2027-08-03T08:00:00Z');
        expect(await remindOngoingWithoutNextRun(day('2027-08-03'), nextNight)).toEqual({ sent: 2, failed: 0 });
        expect(stored.ongoingReminderSentAt).toEqual(nextNight);
    });

    it('sends nothing when another run recorded the reminder first', async () => {
        jest.mocked(prisma.program.findMany).mockResolvedValue([ending] as never);
        tx.program.updateMany.mockResolvedValue({ count: 0 });

        expect(await remindOngoingWithoutNextRun(day('2027-08-02'), now)).toEqual({ sent: 0, failed: 0 });
        expect(enqueueToList).not.toHaveBeenCalled();
        expect(enqueueTemplated).not.toHaveBeenCalled();
    });
});
