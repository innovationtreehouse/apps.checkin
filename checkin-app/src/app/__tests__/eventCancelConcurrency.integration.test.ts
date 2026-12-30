/**
 * @jest-environment node
 */
/**
 * Cancelling a session while a visit linking to it is being written: the cancel
 * waits for that write, then counts the visit for the attended-session rule and
 * audits its detach. The visit write runs on a connection outside prisma's pool
 * and stays uncommitted until the cancel is parked on a lock.
 */
import prisma from '@/lib/prisma';
import { editEventTime, type EventEditContext } from '@/lib/programs/events';
import { Client } from 'pg';
import { fixtureClient } from '@/lib/dev/fixtureClient';

const TAG = 'event-cancel-concurrency-test';
const HOUR = 60 * 60 * 1000;

/** Block until a backend in this database other than `exceptPid` waits on a lock. */
async function waitForLockWaiter(client: Client, exceptPid: number) {
    for (let i = 0; i < 200; i++) {
        const { rows } = await client.query(
            `SELECT 1 FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> $1 LIMIT 1`,
            [exceptPid],
        );
        if (rows.length) return;
        await new Promise(r => setTimeout(r, 25));
    }
    throw new Error('no backend waited on a lock');
}

describe('cancelling a session races a visit write linking to it', () => {
    let actorId: number;
    let participantId: number;
    const householdIds: number[] = [];

    beforeAll(async () => {
        const actor = await fixtureClient.person.create({
            data: { name: 'Cancel Actor', email: `actor-${TAG}@example.com`, isHouseholdLead: true, household: { create: { name: 'Test HH' } } },
        });
        const p = await fixtureClient.person.create({
            data: { name: 'Cancel Attendee', email: `attendee-${TAG}@example.com`, isHouseholdLead: true, household: { create: { name: 'Test HH' } } },
        });
        actorId = actor.id;
        participantId = p.id;
        householdIds.push(actor.householdId, p.householdId);
    });

    afterEach(async () => {
        await prisma.visit.deleteMany({ where: { personId: participantId } });
        await prisma.event.deleteMany({ where: { name: { contains: TAG } } });
        await prisma.auditLog.deleteMany({ where: { actorId } });
    });

    afterAll(async () => {
        await prisma.person.deleteMany({ where: { id: { in: [actorId, participantId] } } });
        await prisma.household.deleteMany({ where: { id: { in: householdIds } } });
    });

    /** A session in progress, as the context the cancel runs with. */
    async function startedSession(asBoard: boolean): Promise<EventEditContext> {
        const created = await prisma.event.create({
            data: { name: `${TAG} session`, startAt: new Date(Date.now() - HOUR), endAt: new Date(Date.now() + HOUR) },
        });
        const event = await prisma.event.findUniqueOrThrow({
            where: { id: created.id },
            include: { program: { include: { volunteers: true } } },
        });
        return { event, actorId, isSysAdminOrBoard: asBoard, isLeadMentor: !asBoard, isCoreVolunteer: false };
    }

    /**
     * Cancels while another transaction holds an uncommitted visit linked to the
     * session, commits that visit once the cancel waits, and returns both.
     */
    async function cancelDuringVisitWrite(ctx: EventEditContext) {
        const holder = new Client({ connectionString: process.env.DATABASE_URL });
        const watcher = new Client({ connectionString: process.env.DATABASE_URL });
        await holder.connect();
        await watcher.connect();
        let pending: ReturnType<typeof editEventTime> | undefined;
        try {
            const { rows: [{ pid }] } = await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
            await holder.query('BEGIN');
            const { rows: [visit] } = await holder.query<{ id: number }>(
                `INSERT INTO "Visit" ("personId", "arrivedAt", "departedAt", "associatedEventId")
                 VALUES ($1, $2, $3, $4) RETURNING id`,
                [participantId, ctx.event.startAt, new Date(), ctx.event.id],
            );

            pending = editEventTime(ctx, { action: 'cancel' });
            await waitForLockWaiter(watcher, pid);
            await holder.query('COMMIT');

            return { result: await pending, visitId: visit.id };
        } finally {
            await holder.query('ROLLBACK').catch(() => { });
            await pending?.catch(() => { });
            await holder.end();
            await watcher.end();
        }
    }

    it('refuses a lead the cancel once the visit commits', async () => {
        const ctx = await startedSession(false);

        const { result, visitId } = await cancelDuringVisitWrite(ctx);

        expect(result.ok).toBe(false);
        expect(await prisma.event.count({ where: { id: ctx.event.id } })).toBe(1);
        expect((await prisma.visit.findUniqueOrThrow({ where: { id: visitId } })).associatedEventId).toBe(ctx.event.id);
    });

    it('detaches and audits the visit when the Board cancels', async () => {
        const ctx = await startedSession(true);

        const { result, visitId } = await cancelDuringVisitWrite(ctx);

        expect(result).toEqual({ ok: true, value: {} });
        expect(await prisma.event.count({ where: { id: ctx.event.id } })).toBe(0);
        expect((await prisma.visit.findUniqueOrThrow({ where: { id: visitId } })).associatedEventId).toBeNull();
        expect(await prisma.auditLog.count({
            where: { actorId, tableName: 'Visit', action: 'EDIT', affectedEntityId: visitId },
        })).toBe(1);
    });
});
