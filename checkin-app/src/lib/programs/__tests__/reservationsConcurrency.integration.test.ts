/**
 * @jest-environment node
 */
/**
 * Reserving a place while the program row is held elsewhere: the last seat goes to
 * one caller only, and a setting that changes before the lock is granted is
 * honoured. The holder runs on a connection outside prisma's pool and commits once
 * every caller under test waits on a lock.
 */
import { Client } from 'pg';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { enrollParticipant } from '@/lib/programs/participantEnrollment';
import { NO_FUTURE_DEADLINE, RESERVATIONS_OFF } from '@/lib/programs/reservationRules';
import { reservePlaces } from '@/lib/programs/reservations';
import { WITH_EMERGENCY_CONTACT } from '@/test-helpers/emergencyContact';
import { fixtureProgramName } from '@/test-helpers/programName';

jest.mock('@/lib/notifications', () => ({ sendNotification: jest.fn().mockResolvedValue(true) }));
jest.mock('@/lib/membership/personAgreementTriggers', () => ({
    ...jest.requireActual('@/lib/membership/personAgreementTriggers'),
    openPersonAgreementOnEngage: jest.fn().mockResolvedValue(null),
}));

const TAG = 'reservations-conc-test';

let leaderId: number;
let first: number;
let second: number;

async function wipe() {
    const people = await prisma.person.findMany({ where: { email: { contains: TAG } }, select: { id: true, householdId: true } });
    const ids = people.map((p) => p.id);
    await prisma.reservationNotice.deleteMany({ where: { personId: { in: ids } } });
    await fixtureClient.programParticipant.deleteMany({ where: { personId: { in: ids } } });
    await prisma.program.deleteMany({ where: { name: { contains: TAG } } });
    await prisma.auditLog.deleteMany({ where: { actorId: { in: ids } } });
    await prisma.person.deleteMany({ where: { id: { in: ids } } });
    await prisma.household.deleteMany({ where: { id: { in: people.map((p) => p.householdId) } } });
}

/** An adult who leads their own household, so they may also claim a place for themself. */
async function adult(name: string): Promise<number> {
    const { id } = await fixtureClient.person.create({
        data: {
            name, email: `${name.toLowerCase()}-${TAG}@example.com`, isHouseholdLead: true, dateOfBirth: new Date('1985-04-01'),
            household: { create: { name: `${TAG} ${name}`, ...WITH_EMERGENCY_CONTACT } },
        },
    });
    return id;
}

/** A free run with one seat, open for enrollment and taking reservations. */
async function oneSeatRun(): Promise<number> {
    const { id } = await prisma.program.create({
        data: {
            ...fixtureProgramName(`${TAG} run`), leadMentorId: leaderId, appliesToYear: 2099,
            startAt: new Date('2099-10-01'), endAt: new Date('2099-12-01'), offSaleAt: new Date('2099-11-01'),
            enrollmentStatus: 'OPEN', maxParticipants: 1,
            reservationsEnabled: true, confirmationDeadline: new Date('2099-09-20'),
            confirmationReminderDays: [3], confirmationRemindersSetAt: new Date(),
        },
    });
    return id;
}

/** Block until `count` backends in this database wait on a lock. */
async function waitForLockWaiters(watcher: Client, count: number) {
    for (let i = 0; i < 200; i++) {
        const { rows } = await watcher.query(
            `SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        );
        if (rows.length >= count) return;
        await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`fewer than ${count} backends waited on a lock`);
}

/** Runs `calls` while `holdSql` holds the program row uncommitted, commits once all of them wait, and returns how each settled. */
async function whileProgramHeld(programId: number, holdSql: string, calls: (() => Promise<unknown>)[]) {
    const holder = new Client({ connectionString: process.env.DATABASE_URL });
    const watcher = new Client({ connectionString: process.env.DATABASE_URL });
    await holder.connect();
    await watcher.connect();
    let pending: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
        await holder.query('BEGIN');
        await holder.query(holdSql, [programId]);
        pending = Promise.allSettled(calls.map((call) => call()));
        await waitForLockWaiters(watcher, calls.length);
        await holder.query('COMMIT');
        return await pending;
    } finally {
        await holder.query('ROLLBACK').catch(() => { });
        await pending;
        await holder.end();
        await watcher.end();
    }
}

const LOCK_ONLY = 'SELECT id FROM "Program" WHERE id = $1 FOR UPDATE';
const places = (programId: number) => prisma.programParticipant.findMany({ where: { programId }, select: { personId: true, status: true } });

beforeAll(async () => {
    await wipe();
    leaderId = await adult('Leader');
    first = await adult('First');
    second = await adult('Second');
});

afterAll(wipe);

describe('the last seat', () => {
    it('goes to one of two reservers', async () => {
        const programId = await oneSeatRun();

        const outcomes = await whileProgramHeld(programId, LOCK_ONLY, [
            () => reservePlaces(programId, [first], leaderId),
            () => reservePlaces(programId, [second], leaderId),
        ]);

        expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
        expect(outcomes.find((o) => o.status === 'rejected')).toMatchObject({ reason: { status: 409, message: expect.stringContaining('Only 0 places are left') } });
        expect(await places(programId)).toEqual([{ personId: outcomes[0].status === 'fulfilled' ? first : second, status: 'RESERVED' }]);
    });

    it('goes to a reserver or a family claiming it, never both', async () => {
        const programId = await oneSeatRun();
        const claim = async () => {
            const outcome = await enrollParticipant(programId, second, { basis: null, orderId: '', note: '', override: false }, { id: second, isSysadmin: false, isBoardMember: false, isFinance: false });
            if ('refused' in outcome) throw new Error(outcome.refused.error);
        };

        const [reserve, claimed] = await whileProgramHeld(programId, LOCK_ONLY, [() => reservePlaces(programId, [first], leaderId), claim]);

        const reserved = reserve.status === 'fulfilled';
        expect(claimed.status).toBe(reserved ? 'rejected' : 'fulfilled');
        expect(reserved ? claimed : reserve).toMatchObject({ reason: { message: expect.stringMatching(/maximum capacity|Only 0 places are left/) } });
        expect(await places(programId)).toEqual([reserved ? { personId: first, status: 'RESERVED' } : { personId: second, status: 'ACTIVE' }]);
    });
});

describe('a setting changed while a reservation waits on the program row', () => {
    it.each([
        ['the switch goes off', `UPDATE "Program" SET "reservationsEnabled" = false WHERE id = $1`, RESERVATIONS_OFF],
        ['the deadline moves into the past', `UPDATE "Program" SET "confirmationDeadline" = '2000-01-01' WHERE id = $1`, NO_FUTURE_DEADLINE],
    ])('refuses when %s, and reserves nobody', async (_change, update, message) => {
        const programId = await oneSeatRun();

        const [outcome] = await whileProgramHeld(programId, update, [() => reservePlaces(programId, [first], leaderId)]);

        expect(outcome).toMatchObject({ status: 'rejected', reason: { status: 409, message } });
        expect(await places(programId)).toEqual([]);
    });
});
