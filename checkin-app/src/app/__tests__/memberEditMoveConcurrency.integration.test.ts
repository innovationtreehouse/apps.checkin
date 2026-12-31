/**
 * @jest-environment node
 *
 * A lead's edit of a household member, against a real database: it changes nobody who left
 * the household while the edit waited, and making someone a lead takes its locks in the
 * order lib/lockOrder.ts states, so it never blocks another request in a cycle.
 */
import { getServerSession } from 'next-auth/next';
import { Client } from 'pg';
import { PATCH } from '@/app/api/household/member/route';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { householdWithLead } from '@/test-helpers/householdLead';
import { deleteMembershipsWithDependents } from '@/test-helpers/membershipCleanup';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/email', () => ({ runPaced: (tasks: Array<() => Promise<unknown>>) => Promise.all(tasks.map((t) => t())), sendEmail: jest.fn().mockResolvedValue(true) }));
// A deadlock is logged as a backend error; the test reads the answer instead.
jest.mock('@/lib/logger', () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() }, logBackendError: jest.fn() }));

const TAG = 'member-edit-move-test';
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

/** A household with a membership, a signed-in lead and a second adult, and another household to move to. */
async function family() {
    const n = seq++;
    const home = await prisma.household.create({ data: { name: `${TAG} home ${n}` } });
    await fixtureClient.orgMembership.create({ data: { memberSince: new Date('2026-01-01'), householdId: home.id, status: 'NONE' } });
    const lead = await fixtureClient.person.create({ data: { name: `Lead ${n}`, email: `lead-${n}-${TAG}@example.com`, householdId: home.id, isHouseholdLead: true, isDeclaredAdult: true } });
    const adult = await fixtureClient.person.create({ data: { name: `Adult ${n}`, email: `adult-${n}-${TAG}@example.com`, householdId: home.id, isDeclaredAdult: true } });
    const elsewhere = await householdWithLead(fixtureClient, { name: `${TAG} elsewhere ${n}` });
    jest.mocked(getServerSession).mockResolvedValue({ user: { id: lead.id } });
    return { homeId: home.id, elsewhere, adultId: adult.id };
}

const edit = (body: Record<string, unknown>) =>
    PATCH(new Request('http://localhost:4000/api/household/member', { method: 'PATCH', body: JSON.stringify(body) }) as unknown as Parameters<typeof PATCH>[0]);
const person = (id: number) => prisma.person.findUniqueOrThrow({ where: { id }, select: { phone: true, isHouseholdLead: true } });

async function holding<T>(act: (holder: Client) => Promise<T>): Promise<T> {
    const holder = new Client({ connectionString: process.env.DATABASE_URL });
    await holder.connect();
    try {
        await holder.query('BEGIN');
        return await act(holder);
    } finally {
        await holder.end();
    }
}

async function wipe() {
    const ids = (await prisma.household.findMany({ where: { name: { startsWith: TAG } }, select: { id: true } })).map((h) => h.id);
    const personIds = (await prisma.person.findMany({ where: { householdId: { in: ids } }, select: { id: true } })).map((p) => p.id);
    await prisma.auditLog.deleteMany({ where: { OR: [{ actorId: { in: personIds } }, { tableName: 'Person', affectedEntityId: { in: personIds } }] } });
    await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: ids } });
    await prisma.person.deleteMany({ where: { id: { in: personIds } } });
    await prisma.household.deleteMany({ where: { id: { in: ids } } });
}

beforeAll(wipe);
afterAll(async () => {
    await wipe();
    await prisma.$disconnect();
});

it('control: with nobody else working, the edit saves and the promotion lands', async () => {
    const f = await family();
    expect((await edit({ personId: f.adultId, phone: '5125551234', isLead: true })).status).toBe(200);
    expect(await person(f.adultId)).toMatchObject({ phone: expect.stringContaining('1234'), isHouseholdLead: true });
});

it('a member who moves away while the edit waits is not edited by their old lead', async () => {
    const f = await family();
    await holding(async (holder) => {
        await holder.query('SELECT id FROM "Household" WHERE id = $1 FOR UPDATE', [f.homeId]);
        await holder.query('UPDATE "Person" SET "householdId" = $1 WHERE id = $2', [f.elsewhere, f.adultId]);
        const saving = edit({ personId: f.adultId, phone: '5125551234' });
        await waitForBlocked(holder);
        await holder.query('COMMIT');
        expect((await saving).status).toBe(404);
    });
    expect((await person(f.adultId)).phone).toBeNull();
});

it('a promotion and a request that locks the membership first both finish', async () => {
    const f = await family();
    const answers = await holding(async (holder) => {
        await holder.query('SELECT id FROM "OrgMembership" WHERE "householdId" = $1 FOR UPDATE', [f.homeId]);
        const saving = edit({ personId: f.adultId, isLead: true });
        await waitForBlocked(holder);
        // The membership, then the household: the order every other request takes.
        const other = await holder.query('SELECT id FROM "Household" WHERE id = $1 FOR UPDATE', [f.homeId]).then(() => 'finished', (e: { code?: string }) => `failed ${e.code}`);
        await holder.query('COMMIT');
        return { other, promotion: (await saving).status };
    });
    expect(answers).toEqual({ other: 'finished', promotion: 200 });
});
