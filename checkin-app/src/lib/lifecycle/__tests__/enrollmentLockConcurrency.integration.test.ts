/**
 * @jest-environment node
 */
/**
 * Two moves race on one enrollment row. The second waits on the row lock the first
 * holds inside `applySteps`, then reads the state the first left; so its audit row
 * and its returned `from` name that state, not the one the row was in when the
 * second move began.
 */
import { Client } from 'pg';
import prisma from '@/lib/prisma';
import { systemActor } from '@/lib/auditActor';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { applySteps } from '@/lib/lifecycle/machine';
import { ENROLLMENT } from '@/lib/programs/enrollmentState';
import { fixtureProgramName } from '@/test-helpers/programName';

const TAG = 'enrollment-lock-race-test';

/**
 * Waits until some transaction in this database is blocked on a lock, or fails
 * after `ms`. It polls on its own connection: the two moves hold the test pool's.
 */
async function untilALockWaits(ms = 10_000): Promise<void> {
    const probe = new Client({ connectionString: process.env.DATABASE_URL });
    await probe.connect();
    try {
        const deadline = Date.now() + ms;
        while (Date.now() < deadline) {
            await probe.query('SELECT pg_stat_clear_snapshot()');
            const { rows } = await probe.query<{ waiting: number }>(
                `SELECT count(*)::int AS waiting FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
                 WHERE NOT l.granted AND a.datname = current_database()`,
            );
            if (rows[0].waiting > 0) return;
            await new Promise((resolve) => setTimeout(resolve, 50));
        }
        throw new Error('No transaction waited on a lock.');
    } finally {
        await probe.end();
    }
}

describe('two enrollment moves on one row', () => {
    let programId: number;
    let personId: number;
    let householdId: number;

    beforeAll(async () => {
        const person = await fixtureClient.person.create({
            data: { name: 'Race Row', email: `${TAG}@example.com`, isHouseholdLead: true, household: { create: { name: TAG } } },
        });
        personId = person.id;
        householdId = person.householdId;
        const leaderId = (await fixtureClient.person.create({ data: { name: 'Program Leader', householdId } })).id;
        programId = (await prisma.program.create({
            data: { leadMentorId: leaderId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName(TAG), enrollmentStatus: 'OPEN' },
        })).id;
        await fixtureClient.programParticipant.create({
            data: { programId, personId, status: 'PENDING', isPaymentPlanRequested: true, feeHelpRequest: 'OPEN', inventoryHeldAt: new Date() },
        });
    });

    afterAll(async () => {
        await prisma.auditLog.deleteMany({ where: { tableName: 'ProgramParticipant', secondaryAffectedEntity: programId } });
        await fixtureClient.programParticipant.deleteMany({ where: { programId } });
        await prisma.program.delete({ where: { id: programId } });
        await prisma.person.deleteMany({ where: { householdId } });
        await prisma.household.delete({ where: { id: householdId } });
    });

    it('makes the second wait for the first, then report and audit the state the first left', async () => {
        const key = { programId, personId };
        const actor = systemActor('system:dev-seed');
        let releaseFirst = () => {};
        const firstHolds = new Promise<void>((resolve) => {
            releaseFirst = resolve;
        });
        let firstMoved = () => {};
        const moved = new Promise<void>((resolve) => {
            firstMoved = resolve;
        });

        const first = prisma.$transaction(async (tx) => {
            const denied = await applySteps(tx, ENROLLMENT, key, 'denyHeld', { actor, reason: 'race: first' });
            firstMoved();
            await firstHolds;
            return denied;
        }, { timeout: 30_000 });
        await moved;

        let secondDone = false;
        const second = applySteps(prisma, ENROLLMENT, key, 'withdraw', { actor, reason: 'race: second', with: { endedAt: new Date() } }).finally(() => {
            secondDone = true;
        });
        await untilALockWaits();
        expect(secondDone).toBe(false);

        releaseFirst();
        const [denied, withdrawn] = await Promise.all([first, second]);

        expect(denied).toMatchObject({ applied: true, from: 'PENDING_HELD', to: 'PENDING_HELD_DENIED' });
        expect(withdrawn).toMatchObject({ applied: true, from: 'PENDING_HELD_DENIED', to: 'WITHDRAWN' });
        const audits = await prisma.auditLog.findMany({
            where: { tableName: 'ProgramParticipant', affectedEntityId: personId, secondaryAffectedEntity: programId },
            orderBy: { id: 'asc' },
            select: { oldData: true, newData: true },
        });
        expect(audits).toEqual([
            { oldData: { status: 'PENDING_HELD' }, newData: { status: 'PENDING_HELD_DENIED', reason: 'race: first' } },
            { oldData: { status: 'PENDING_HELD_DENIED' }, newData: { status: 'WITHDRAWN', reason: 'race: second' } },
        ]);
    });
});
