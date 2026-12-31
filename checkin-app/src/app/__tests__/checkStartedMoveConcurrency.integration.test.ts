/**
 * @jest-environment node
 *
 * Marking a background check started, against a real database: a person who moves household
 * while the mark waits on a lock gets a review for the household they are in, and a review
 * that gains its household says so in the audit log.
 */
import { Client } from 'pg';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { roleRows } from '@/lib/dev/fixtureRoles';
import { markCheckStarted } from '@/lib/membership/checkStarted';
import { applicationTracks } from '@/test-helpers/applicationTracks';
import { householdWithLead } from '@/test-helpers/householdLead';
import { deleteMembershipsWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';

jest.mock('@/lib/email', () => ({ runPaced: (tasks: Array<() => Promise<unknown>>) => Promise.all(tasks.map((t) => t())), sendEmail: jest.fn().mockResolvedValue(true) }));

const TAG = 'check-started-move-test';
let seq = 0;

/** Waits until another backend of this database is waiting on a row lock. */
async function waitForBlocked(holder: Client) {
    for (let i = 0; i < 80; i++) {
        await holder.query('SELECT pg_stat_clear_snapshot()');
        const { rows } = await holder.query<{ blocked: number }>(
            `SELECT count(*)::int AS blocked FROM pg_stat_activity
             WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'`,
        );
        if (rows[0].blocked >= 1) return;
        await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('Nothing ever waited on the lock.');
}

/** An adult in a household with a membership, a second household to move to, and a Board member. */
async function setUp() {
    const n = seq++;
    const from = await householdWithLead(fixtureClient, { name: `${TAG} from ${n}` });
    const to = await householdWithLead(fixtureClient, { name: `${TAG} to ${n}` });
    await fixtureClient.orgMembership.create({ data: { memberSince: new Date('2026-01-01'), householdId: from, status: 'NONE' } });
    const adult = await fixtureClient.person.create({ data: { name: `Adult ${n}`, email: `adult-${n}-${TAG}@example.com`, householdId: from, isDeclaredAdult: true } });
    const roles = { isBoardMember: true };
    const boardHousehold = await householdWithLead(fixtureClient, { name: `${TAG} board ${n}` });
    const board = await fixtureClient.person.create({ data: { name: `Board ${n}`, email: `board-${n}-${TAG}@example.com`, householdId: boardHousehold, ...roles, roles: roleRows(roles) } });
    return { from, to, adultId: adult.id, boardId: board.id };
}

const reviewOf = (personId: number) => prisma.orgMembershipProcess.findFirst({ where: { kind: 'PERSON_BG', subjectPersonId: personId }, orderBy: { id: 'desc' } });

async function wipe() {
    const ids = (await prisma.household.findMany({ where: { name: { startsWith: TAG } }, select: { id: true } })).map((h) => h.id);
    const personIds = (await prisma.person.findMany({ where: { householdId: { in: ids } }, select: { id: true } })).map((p) => p.id);
    const processes = { OR: [{ subjectPersonId: { in: personIds } }, { requestedForHouseholdId: { in: ids } }] };
    const processIds = (await prisma.orgMembershipProcess.findMany({ where: processes, select: { id: true } })).map((p) => p.id);
    await prisma.auditLog.deleteMany({ where: { OR: [{ tableName: 'OrgMembershipProcess', affectedEntityId: { in: processIds } }, { actorId: { in: personIds } }] } });
    await deleteProcessesWithDependents(fixtureClient, { where: processes });
    await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: ids } });
    await prisma.person.deleteMany({ where: { id: { in: personIds } } });
    await prisma.household.deleteMany({ where: { id: { in: ids } } });
}

beforeAll(wipe);
afterAll(async () => {
    await wipe();
    await prisma.$disconnect();
});

it('control: a person who stays put gets a review for their household', async () => {
    const f = await setUp();
    await markCheckStarted(f.adultId, f.boardId);
    expect((await reviewOf(f.adultId))?.requestedForHouseholdId).toBe(f.from);
});

it('a person who moves while the mark waits is not reviewed for the household they left', async () => {
    const f = await setUp();
    const holder = new Client({ connectionString: process.env.DATABASE_URL });
    await holder.connect();
    try {
        await holder.query('BEGIN');
        await holder.query('SELECT id FROM "OrgMembership" WHERE "householdId" = $1 FOR UPDATE', [f.from]);
        await holder.query('UPDATE "Person" SET "householdId" = $1 WHERE id = $2', [f.to, f.adultId]);
        const mark = markCheckStarted(f.adultId, f.boardId).catch(() => null); // refusing is as good as following the move
        await waitForBlocked(holder);
        await holder.query('COMMIT');
        await mark;
    } finally {
        await holder.end();
    }
    expect((await reviewOf(f.adultId))?.requestedForHouseholdId ?? null).not.toBe(f.from);
});

it('a review already marked that gains its household has an audit row saying so', async () => {
    const f = await setUp();
    const review = await fixtureClient.orgMembershipProcess.create({
        data: { kind: 'PERSON_BG', ...applicationTracks('PERSON_BG', 'PENDING_BG_REVIEW'), subjectPersonId: f.adultId, bgConsentAt: new Date() },
    });
    await markCheckStarted(f.adultId, f.boardId);
    expect((await reviewOf(f.adultId))?.requestedForHouseholdId).toBe(f.from);
    const rows = await prisma.auditLog.findMany({ where: { tableName: 'OrgMembershipProcess', affectedEntityId: review.id } });
    expect(rows.filter((r) => JSON.stringify(r.newData).includes('requestedForHouseholdId'))).toHaveLength(1);
});
