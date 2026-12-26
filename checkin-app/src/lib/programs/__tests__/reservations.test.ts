/**
 * @jest-environment node
 *
 * Reservations: who may confirm or decline (read from the database, never the
 * session), the family's checks at confirmation, and the reserve gates.
 */
import type { Program } from '@/generated/prisma/client';
import prisma from '@/lib/prisma';
import { carryOverCandidates, confirmReservation, declineReservation, movePlace, releaseAtDeadline, reservePlaces, unreservePlace } from '@/lib/programs/reservations';
import { NO_FUTURE_DEADLINE, REMINDERS_FIRST, RESERVATIONS_OFF } from '@/lib/programs/reservationRules';
import { deleteAndReleaseHold, ProgramCapacityError } from '@/lib/program/capacity';
import { isMembershipFeeSettledThrough } from '@/lib/orgMembership';
import { setsHouseholdAges } from '@/lib/household/leads';
import { householdMayEnrol } from '@/lib/emergencyContacts/service';

const TODAY = new Date('2099-09-10T00:00:00Z');
jest.mock('@/lib/appSettings', () => ({ orgToday: jest.fn(async () => new Date('2099-09-10T00:00:00Z')) }));
jest.mock('@/lib/household/archiveGuard', () => ({ lockLiveHouseholdsOf: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/lib/household/leads', () => ({
    householdHasAdultLead: jest.fn().mockResolvedValue(true),
    setsHouseholdAges: jest.fn().mockResolvedValue(true),
    householdLeadsWhere: (householdId: number) => ({ householdId, isHouseholdLead: true }),
}));
jest.mock('@/lib/emergencyContacts/service', () => ({ householdMayEnrol: jest.fn().mockResolvedValue(true), NO_EMERGENCY_CONTACT_TO_ENROL: 'no contact' }));
jest.mock('@/lib/orgMembership', () => ({
    isMembershipFeeSettledThrough: jest.fn().mockResolvedValue(true),
    programCoverageDate: jest.fn().mockResolvedValue(new Date('2100-08-31T00:00:00Z')),
}));
jest.mock('@/lib/programs/storeClosed', () => ({ isProgramStoreClosed: jest.fn().mockResolvedValue(false) }));
jest.mock('@/lib/notifications', () => ({ sendNotification: jest.fn().mockResolvedValue(true) }));
jest.mock('@/lib/membership/personAgreementTriggers', () => ({ openPersonAgreementOnEngage: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/lib/program/capacity', () => {
    const actual = jest.requireActual('@/lib/program/capacity');
    return { ...actual, lockProgramForClaim: jest.fn().mockResolvedValue(undefined), deleteAndReleaseHold: jest.fn().mockResolvedValue({ released: false, shopifyOk: true }) };
});

jest.mock('@/lib/shopify/stock', () => ({
    ...jest.requireActual('@/lib/shopify/stock'),
    changeProgramStockWith: jest.fn(async (_program: unknown, _reason: string, change: (t: unknown) => Promise<{ result: unknown; delta: number }>) => {
        const { result, delta } = await change(mockTx());
        mockStockDeltas.push(delta);
        return { result, landed: true };
    }),
}));
const mockStockDeltas: number[] = [];
const mockTx = () => tx;

const run = {
    id: 5, name: 'Robotics', phase: 'PLANNING', startAt: new Date('2099-10-01T00:00:00Z'), endAt: new Date('2099-12-01T00:00:00Z'),
    appliesToYear: 2099, minAge: 10, maxAge: 18, orgMemberOnly: false, maxParticipants: 10,
    orgMemberPriceCents: 0, nonOrgMemberPriceCents: 0, shopifyVariantId: null,
    reservationsEnabled: true, confirmationDeadline: new Date('2099-09-20T00:00:00Z'),
    confirmationReminderDays: [14, 3], confirmationRemindersSetAt: new Date('2099-09-01T00:00:00Z'),
} as unknown as Program;

const KID = { id: 20, householdId: 4, dateOfBirth: new Date('2087-01-01T00:00:00Z'), isDeclaredAdult: false };
const LEAD = { id: 30, dateOfBirth: new Date('1980-01-01T00:00:00Z'), isDeclaredAdult: false };

const tx = {
    $queryRaw: jest.fn(),
    $queryRawUnsafe: jest.fn(),
    program: { findUniqueOrThrow: jest.fn(), count: jest.fn() },
    programParticipant: { create: jest.fn(), updateMany: jest.fn(), findFirst: jest.fn(), findUniqueOrThrow: jest.fn(), findUnique: jest.fn(), delete: jest.fn() },
    rSVP: { deleteMany: jest.fn() },
    reservationNotice: { create: jest.fn() },
    auditLog: { create: jest.fn() },
};

jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        $transaction: (fn: (t: unknown) => unknown) => fn(tx),
        program: { findUnique: jest.fn() },
        person: { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn() },
        programParticipant: { findUnique: jest.fn(), findMany: jest.fn() },
        auditLog: { create: jest.fn() },
    },
}));

const db = prisma as unknown as {
    program: { findUnique: jest.Mock };
    person: { findUnique: jest.Mock; findFirst: jest.Mock; findMany: jest.Mock };
    programParticipant: { findUnique: jest.Mock; findMany: jest.Mock };
};

beforeEach(() => {
    jest.clearAllMocks();
    mockStockDeltas.length = 0;
    db.program.findUnique.mockResolvedValue(run);
    db.person.findUnique.mockResolvedValue(KID);
    db.person.findFirst.mockResolvedValue(LEAD);
    db.person.findMany.mockResolvedValue([{ id: KID.id, name: 'Kid', dateOfBirth: KID.dateOfBirth, isDeclaredAdult: false, household: { archivedAt: null } }]);
    db.programParticipant.findUnique.mockResolvedValue({ status: 'RESERVED' });
    db.programParticipant.findMany.mockResolvedValue([]);
    tx.program.findUniqueOrThrow.mockResolvedValue(run);
    tx.programParticipant.create.mockImplementation(async ({ data }: { data: object }) => data);
    tx.programParticipant.updateMany.mockResolvedValue({ count: 1 });
    tx.programParticipant.findFirst.mockResolvedValue({ programId: run.id, personId: KID.id, status: 'RESERVED', inventoryHeldAt: null, feeHelpRequest: 'NONE' });
    tx.programParticipant.findUniqueOrThrow.mockResolvedValue({ programId: run.id, personId: KID.id, status: 'ACTIVE' });
});

describe('confirming', () => {
    it('refuses someone under 18 confirming for themself, judged from the database', async () => {
        await expect(confirmReservation(run.id, KID.id, { id: KID.id })).rejects.toMatchObject({ status: 403 });
        expect(tx.programParticipant.updateMany).not.toHaveBeenCalled();
    });

    it('refuses someone who is not a lead of the household', async () => {
        db.person.findFirst.mockResolvedValue(null);
        await expect(confirmReservation(run.id, KID.id, { id: 99 })).rejects.toMatchObject({ status: 403 });
    });

    it('refuses a household lead under 18', async () => {
        db.person.findFirst.mockResolvedValue({ dateOfBirth: new Date('2085-01-01T00:00:00Z'), isDeclaredAdult: false });
        await expect(confirmReservation(run.id, KID.id, { id: LEAD.id })).rejects.toMatchObject({ status: 403 });
    });

    it('asks someone of unknown age, for themself or as a lead, for a date of birth', async () => {
        const unknown = { householdId: 4, dateOfBirth: null, isDeclaredAdult: false };
        db.person.findUnique.mockResolvedValueOnce({ id: KID.id, ...unknown });
        await expect(confirmReservation(run.id, KID.id, { id: KID.id })).rejects.toMatchObject({ status: 403, message: expect.stringContaining('Add your date of birth') });
        db.person.findFirst.mockResolvedValue(unknown);
        await expect(confirmReservation(run.id, KID.id, { id: LEAD.id })).rejects.toMatchObject({ status: 403, message: expect.stringContaining('Add your date of birth') });
        expect(tx.programParticipant.updateMany).not.toHaveBeenCalled();
    });

    it('sends someone of unknown age to a household lead when they may not set their own age', async () => {
        db.person.findUnique.mockResolvedValueOnce({ ...KID, dateOfBirth: null });
        jest.mocked(setsHouseholdAges).mockResolvedValueOnce(false);
        await expect(confirmReservation(run.id, KID.id, { id: KID.id })).rejects.toMatchObject({ status: 403, message: 'A household lead must add your date of birth before you can confirm your place.' });
        expect(setsHouseholdAges).toHaveBeenCalledWith(prisma, KID.id, KID.householdId);
        expect(tx.programParticipant.updateMany).not.toHaveBeenCalled();
    });

    it('lets a known-adult lead confirm a free run straight to ACTIVE', async () => {
        await confirmReservation(run.id, KID.id, { id: LEAD.id });
        expect(tx.programParticipant.updateMany.mock.calls[0][0]).toMatchObject({ where: { programId: run.id, personId: KID.id, AND: [{ status: 'RESERVED' }, {}] }, data: { status: 'ACTIVE' } });
    });

    it('makes a priced run PENDING, owed from now', async () => {
        db.program.findUnique.mockResolvedValue({ ...run, orgMemberPriceCents: 5000, nonOrgMemberPriceCents: 6000, shopifyVariantId: '1', claimantShopifyVariantId: '2' });
        await confirmReservation(run.id, KID.id, { id: LEAD.id });
        const { data } = tx.programParticipant.updateMany.mock.calls[0][0];
        expect(data.status).toBe('PENDING');
        expect(data.pendingSince).toBeInstanceOf(Date);
    });

    describe('on a run with a $0 member price beside a full price', () => {
        const freeToMembers = { ...run, orgMemberPriceCents: 0, nonOrgMemberPriceCents: 6000, shopifyVariantId: '1', claimantShopifyVariantId: '2' };
        const written = () => tx.programParticipant.updateMany.mock.calls[0][0].data;

        it('seats a covered member at once and takes the seat off sale', async () => {
            db.program.findUnique.mockResolvedValue(freeToMembers);
            await confirmReservation(run.id, KID.id, { id: LEAD.id });
            expect(written()).toMatchObject({ status: 'ACTIVE', pendingSince: null, enrollmentBasis: 'COMP', seatTakenWithoutSaleAt: expect.any(Date) });
            expect(mockStockDeltas).toEqual([-1]);
        });

        it('leaves a household whose membership does not cover the year to pay', async () => {
            db.program.findUnique.mockResolvedValue(freeToMembers);
            (isMembershipFeeSettledThrough as jest.Mock).mockResolvedValueOnce(false);
            await confirmReservation(run.id, KID.id, { id: LEAD.id });
            expect(written()).toMatchObject({ status: 'PENDING' });
            expect(written()).not.toHaveProperty('enrollmentBasis');
            expect(mockStockDeltas).toEqual([0]);
        });

        it('does not read a blank member price as $0', async () => {
            db.program.findUnique.mockResolvedValue({ ...freeToMembers, orgMemberPriceCents: null });
            await confirmReservation(run.id, KID.id, { id: LEAD.id });
            expect(written().status).toBe('PENDING');
        });
    });

    it('runs the emergency-contact check', async () => {
        (householdMayEnrol as jest.Mock).mockResolvedValueOnce(false);
        await expect(confirmReservation(run.id, KID.id, { id: LEAD.id })).rejects.toMatchObject({ status: 400 });
    });

    it("refuses on a members-only run until membership covers the run's year", async () => {
        db.program.findUnique.mockResolvedValue({ ...run, orgMemberOnly: true });
        (isMembershipFeeSettledThrough as jest.Mock).mockResolvedValueOnce(false);
        await expect(confirmReservation(run.id, KID.id, { id: LEAD.id })).rejects.toMatchObject({ status: 409 });
    });

    it('refuses after the deadline', async () => {
        db.program.findUnique.mockResolvedValue({ ...run, confirmationDeadline: new Date(TODAY.getTime() - 86_400_000) });
        await expect(confirmReservation(run.id, KID.id, { id: LEAD.id })).rejects.toMatchObject({ status: 409 });
    });

    it('refuses a priced run with no payment link, telling the family to ask the leader', async () => {
        db.program.findUnique.mockResolvedValue({ ...run, orgMemberPriceCents: 5000, nonOrgMemberPriceCents: 6000 });
        await expect(confirmReservation(run.id, KID.id, { id: LEAD.id })).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/no payment link yet.*Ask the program's leader to tell the Board/) });
        expect(tx.programParticipant.updateMany).not.toHaveBeenCalled();
    });

    it('refuses a place that is no longer reserved', async () => {
        db.programParticipant.findUnique.mockResolvedValue({ status: 'PENDING' });
        await expect(confirmReservation(run.id, KID.id, { id: LEAD.id })).rejects.toMatchObject({ status: 404 });
    });
});

describe('declining', () => {
    it('removes only a RESERVED row and queues no notice', async () => {
        await declineReservation(run.id, KID.id, { id: LEAD.id });
        expect((deleteAndReleaseHold as jest.Mock).mock.calls[0][3]).toBe('RESERVED');
        expect(tx.reservationNotice.create).not.toHaveBeenCalled();
    });

    it('refuses someone under 18 declining for themself', async () => {
        await expect(declineReservation(run.id, KID.id, { id: KID.id })).rejects.toMatchObject({ status: 403 });
    });
});

describe('reserving', () => {
    it('writes a RESERVED row owing nothing, with who reserved it and a notice', async () => {
        const batch = await reservePlaces(run.id, [KID.id], LEAD.id);
        expect(batch).toMatchObject({ reserved: 1, insideReminderWindow: true });
        expect(tx.programParticipant.create.mock.calls[0][0].data).toMatchObject({ status: 'RESERVED', pendingSince: null, reservedById: LEAD.id });
        expect(tx.reservationNotice.create).toHaveBeenCalledWith({ data: { personId: KID.id, programId: run.id, kind: 'RESERVED' } });
    });

    it('refuses until the reminder schedule is saved', async () => {
        db.program.findUnique.mockResolvedValue({ ...run, confirmationRemindersSetAt: null });
        await expect(reservePlaces(run.id, [KID.id], LEAD.id)).rejects.toMatchObject({ status: 409, message: REMINDERS_FIRST });
    });

    it("refuses someone outside the run's ages", async () => {
        db.person.findMany.mockResolvedValue([{ id: KID.id, name: 'Kid', dateOfBirth: new Date('2060-01-01T00:00:00Z'), isDeclaredAdult: false, household: { archivedAt: null } }]);
        await expect(reservePlaces(run.id, [KID.id], LEAD.id)).rejects.toMatchObject({ status: 409 });
    });

    it("reserves on a members-only run someone whose membership does not cover the run's year", async () => {
        db.program.findUnique.mockResolvedValue({ ...run, orgMemberOnly: true });
        (isMembershipFeeSettledThrough as jest.Mock).mockResolvedValueOnce(false);
        expect(await reservePlaces(run.id, [KID.id], LEAD.id)).toMatchObject({ reserved: 1 });
        expect(tx.programParticipant.create.mock.calls[0][0].data).toMatchObject({ personId: KID.id, status: 'RESERVED' });
    });

    it.each([
        ['free', {}],
        ['priced', { orgMemberPriceCents: 5000, nonOrgMemberPriceCents: 6000, shopifyVariantId: '1' }],
    ])('writes the same RESERVED place on a %s run', async (_kind, prices) => {
        db.program.findUnique.mockResolvedValue({ ...run, ...prices });
        await reservePlaces(run.id, [KID.id], LEAD.id);
        expect(tx.programParticipant.create.mock.calls[0][0].data).toEqual({
            programId: run.id, personId: KID.id, status: 'RESERVED', pendingSince: null, reservedById: LEAD.id, reservedAt: expect.any(Date),
        });
    });

    it('reserves someone in the household of the leader reserving them', async () => {
        db.person.findUnique.mockImplementation(async ({ where }: { where: { id: number } }) => ({ [KID.id]: KID, [LEAD.id]: { ...LEAD, householdId: KID.householdId } })[where.id] ?? null);
        db.person.findMany.mockResolvedValue([{ ...KID, name: 'Kid', household: { archivedAt: null } }]);
        expect(await reservePlaces(run.id, [KID.id], LEAD.id)).toMatchObject({ reserved: 1 });
        expect(tx.programParticipant.create.mock.calls[0][0].data).toMatchObject({ personId: KID.id, status: 'RESERVED', reservedById: LEAD.id });
    });

    it.each([
        ['the switch is off', { reservationsEnabled: false }, RESERVATIONS_OFF],
        ['the deadline is today', { confirmationDeadline: TODAY }, NO_FUTURE_DEADLINE],
    ])('refuses when the locked row says %s, whatever the first read said', async (_change, locked, message) => {
        tx.program.findUniqueOrThrow.mockResolvedValue({ ...run, ...locked });
        await expect(reservePlaces(run.id, [KID.id], LEAD.id)).rejects.toMatchObject({ status: 409, message });
        expect(tx.programParticipant.create).not.toHaveBeenCalled();
    });

    it('names the places left when the run is full', async () => {
        const { lockProgramForClaim } = jest.requireMock('@/lib/program/capacity');
        lockProgramForClaim.mockRejectedValueOnce(new ProgramCapacityError(0));
        await expect(reservePlaces(run.id, [KID.id], LEAD.id)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('Only 0 places are left') });
    });
});

describe('carrying over the previous run', () => {
    it('has nobody to offer on a run that follows no other', async () => {
        db.program.findUnique.mockResolvedValue({ ...run, previousRunId: null });
        expect(await carryOverCandidates(run.id)).toEqual([]);
        expect(db.programParticipant.findMany).not.toHaveBeenCalled();
    });

    it('gives each person a verdict, with paid and unpaid places ticked and withdrawn ones not', async () => {
        const PREVIOUS = 4;
        const roster = [
            { personId: 21, status: 'ACTIVE', name: 'Paid' },
            { personId: 22, status: 'PENDING', name: 'Unpaid' },
            { personId: 23, status: 'WITHDRAWN', name: 'Left' },
            { personId: 24, status: 'ACTIVE', name: 'Grown' },
            { personId: 25, status: 'ACTIVE', name: 'Here' },
        ];
        db.program.findUnique.mockResolvedValue({ ...run, previousRunId: PREVIOUS });
        db.programParticipant.findMany.mockImplementation(async ({ where }: { where: { programId: number } }) => where.programId === PREVIOUS
            ? roster.map(({ personId, status, name }) => ({ personId, status, person: { name } }))
            : [{ personId: 25, status: 'RESERVED' }]);
        db.person.findMany.mockResolvedValue(roster.map(({ personId, name }) => ({
            id: personId, name, dateOfBirth: name === 'Grown' ? new Date('2070-01-01T00:00:00Z') : KID.dateOfBirth, isDeclaredAdult: false, household: { archivedAt: null },
        })));

        expect(await carryOverCandidates(run.id)).toEqual([
            { personId: 21, name: 'Paid', previousStatus: 'ACTIVE', ticked: true, verdict: 'eligible' },
            { personId: 22, name: 'Unpaid', previousStatus: 'PENDING', ticked: true, verdict: 'eligible' },
            { personId: 23, name: 'Left', previousStatus: 'WITHDRAWN', ticked: false, verdict: 'eligible' },
            { personId: 24, name: 'Grown', previousStatus: 'ACTIVE', ticked: false, verdict: 'too old' },
            { personId: 25, name: 'Here', previousStatus: 'ACTIVE', ticked: false, verdict: 'already on run' },
        ]);
    });
});

describe('unreserving', () => {
    it('removes only a RESERVED row and queues a RELEASED notice', async () => {
        (deleteAndReleaseHold as jest.Mock).mockImplementationOnce(async (_p, _person, _run, _only, { alsoInTx }) => {
            await alsoInTx?.(tx);
            return { released: false, shopifyOk: true };
        });
        await unreservePlace(run.id, KID.id, LEAD.id);
        expect((deleteAndReleaseHold as jest.Mock).mock.calls[0][3]).toBe('RESERVED');
        expect(tx.reservationNotice.create).toHaveBeenCalledWith({ data: { personId: KID.id, programId: run.id, kind: 'RELEASED' } });
    });
});

describe('releasing at the deadline', () => {
    it('removes only a RESERVED row on a run still past its deadline, filed as the nightly run, with the caller\'s writes and no notice', async () => {
        (deleteAndReleaseHold as jest.Mock).mockImplementationOnce(async (_p, _person, _run, _only, { alsoInTx }) => {
            await alsoInTx?.(tx);
            return { released: false, shopifyOk: true };
        });
        const alsoInTx = jest.fn().mockResolvedValue(undefined);
        await releaseAtDeadline(run, KID.id, TODAY, alsoInTx);
        expect((deleteAndReleaseHold as jest.Mock).mock.calls[0][3]).toEqual({ status: 'RESERVED', program: { confirmationDeadline: { lt: TODAY } } });
        const { audit } = (deleteAndReleaseHold as jest.Mock).mock.calls[0][4];
        const row = { programId: run.id, personId: KID.id, status: 'RESERVED' };
        expect(audit.actor).toEqual({ actorId: 0, actorSystem: 'cron:nightly' });
        expect(audit.record(row)).toEqual({ action: 'DELETE', oldData: row });
        expect(alsoInTx).toHaveBeenCalledWith(tx);
        expect(tx.reservationNotice.create).not.toHaveBeenCalled();
    });

    it('releases nothing once the row no longer matches, a moved deadline included', async () => {
        (deleteAndReleaseHold as jest.Mock).mockRejectedValueOnce(Object.assign(new Error('not found'), { code: 'P2025' }));
        await expect(releaseAtDeadline(run, KID.id, TODAY, jest.fn())).rejects.toMatchObject({ status: 404 });
    });
});

describe('moving', () => {
    const FROM = 3;
    const { lockProgramForClaim } = jest.requireMock('@/lib/program/capacity');
    const lockOrder = (): number[] => {
        const order: [number, number][] = [
            ...tx.$queryRaw.mock.calls.map((call: unknown[], i: number): [number, number] => [tx.$queryRaw.mock.invocationCallOrder[i], call[1] as number]),
            ...lockProgramForClaim.mock.calls.map((call: unknown[], i: number): [number, number] => [lockProgramForClaim.mock.invocationCallOrder[i], call[1] as number]),
        ];
        return order.sort((a, b) => a[0] - b[0]).map(([, id]) => id);
    };

    beforeEach(() => {
        db.program.findUnique.mockImplementation(async ({ where }: { where: { id: number } }) => ({ ...run, id: where.id, name: where.id === FROM ? 'Team A' : 'Team B' }));
        tx.programParticipant.findUnique.mockResolvedValue({ status: 'RESERVED' });
        tx.programParticipant.delete.mockImplementation(async ({ where }: { where: object }) => ({ ...where, status: 'RESERVED' }));
        tx.program.count.mockResolvedValue(0);
    });

    it('removes the old place and reserves the new one, with an audit row and a notice for each', async () => {
        const batch = await movePlace(FROM, run.id, KID.id, LEAD.id);
        expect(batch).toMatchObject({ programId: run.id, reserved: 1 });
        expect(lockProgramForClaim).toHaveBeenCalledWith(tx, run.id, 1, true);
        expect(tx.programParticipant.delete).toHaveBeenCalledWith({ where: { programId_personId: { programId: FROM, personId: KID.id }, AND: [{ status: 'RESERVED' }, { status: 'RESERVED' }] } });
        expect(tx.programParticipant.create.mock.calls[0][0].data).toMatchObject({ programId: run.id, personId: KID.id, status: 'RESERVED', reservedById: LEAD.id });
        expect(tx.auditLog.create.mock.calls.map(([{ data }]: [{ data: { action: string; secondaryAffectedEntity: number; actorId: number } }]) => [data.action, data.secondaryAffectedEntity, data.actorId]))
            .toEqual([['DELETE', FROM, LEAD.id], ['CREATE', run.id, LEAD.id]]);
        expect(tx.reservationNotice.create.mock.calls.map(([{ data }]: [{ data: object }]) => data)).toEqual([
            { personId: KID.id, programId: FROM, kind: 'RELEASED' },
            { personId: KID.id, programId: run.id, kind: 'RESERVED' },
        ]);
    });

    it('locks both runs in ascending id order, whichever way the move goes', async () => {
        await movePlace(FROM, run.id, KID.id, LEAD.id);
        expect(lockOrder()).toEqual([FROM, run.id]);
        jest.clearAllMocks();
        await movePlace(run.id, FROM, KID.id, LEAD.id);
        expect(lockOrder()).toEqual([FROM, run.id]);
    });

    it('refuses a move to the same run', async () => {
        await expect(movePlace(run.id, run.id, KID.id, LEAD.id)).rejects.toMatchObject({ status: 400 });
    });

    it('refuses when the new run takes no reservations, and keeps the old place', async () => {
        db.program.findUnique.mockImplementation(async ({ where }: { where: { id: number } }) => ({ ...run, id: where.id, confirmationRemindersSetAt: null }));
        await expect(movePlace(FROM, run.id, KID.id, LEAD.id)).rejects.toMatchObject({ status: 409, message: REMINDERS_FIRST });
        expect(tx.programParticipant.delete).not.toHaveBeenCalled();
    });

    it('refuses someone the new run may not reserve', async () => {
        db.programParticipant.findMany.mockResolvedValue([{ personId: KID.id, status: 'ACTIVE' }]);
        await expect(movePlace(FROM, run.id, KID.id, LEAD.id)).rejects.toMatchObject({ status: 409, message: 'Kid is already on this run.' });
    });

    it('names the places left when the new run is full, and keeps the old place', async () => {
        lockProgramForClaim.mockRejectedValueOnce(new ProgramCapacityError(0));
        await expect(movePlace(FROM, run.id, KID.id, LEAD.id)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('Only 0 places are left') });
        expect(tx.programParticipant.delete).not.toHaveBeenCalled();
    });

    it('refuses a confirmed or paid place on the old run', async () => {
        tx.programParticipant.findUnique.mockResolvedValue({ status: 'PENDING' });
        await expect(movePlace(FROM, run.id, KID.id, LEAD.id)).rejects.toMatchObject({ status: 409 });
        expect(tx.programParticipant.delete).not.toHaveBeenCalled();
    });

    it('refuses when the person has no place on the old run', async () => {
        tx.programParticipant.findUnique.mockResolvedValue(null);
        await expect(movePlace(FROM, run.id, KID.id, LEAD.id)).rejects.toMatchObject({ status: 404 });
    });

    it('refuses when the old place was confirmed between the read and the delete', async () => {
        tx.programParticipant.delete.mockRejectedValue(Object.assign(new Error('not found'), { code: 'P2025' }));
        await expect(movePlace(FROM, run.id, KID.id, LEAD.id)).rejects.toMatchObject({ status: 409 });
    });
});
