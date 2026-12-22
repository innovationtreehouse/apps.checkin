/**
 * @jest-environment node
 */
/**
 * The database refuses any commit that leaves a household with members but no lead,
 * and every service path that moves a lead or a member commits under that check.
 * The integration template runs with the trigger off for fixtures; this suite turns it on.
 */
import { Client } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@/generated/prisma/client';
import { waitersBehind } from '@checkin/pg-test-harness/lockGate';
import type { NextRequest } from 'next/server';
import { getServerSession } from 'next-auth/next';
import prisma from '@/lib/prisma';
import { asFixtureClient, fixtureClient } from '@/lib/dev/fixtureClient';
import { deletePerson } from '@/lib/person/householdCommands';
import { includeArchivedHouseholds } from '@/lib/household/archived';
import { addHouseholdLead, removeHouseholdLead } from '@/lib/household/leads';
import { POST as mergePOST } from '@/app/api/membership-ops/people/merge/route';
import { POST as movePOST } from '@/app/api/membership-ops/people/[id]/household/route';
import { POST as archivePOST } from '@/app/api/membership-ops/households/[id]/archive/route';
import { deleteMembershipsWithDependents } from '@/test-helpers/membershipCleanup';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/email', () => ({ runPaced: (tasks: Array<() => Promise<unknown>>) => Promise.all(tasks.map((t) => t())), sendEmail: jest.fn().mockResolvedValue(true) }));
jest.mock('@/lib/shopifyRead/client', () => ({
    isConfigured: () => true,
    lineVariantStats: async () => ({ lines: 0, withVariant: 0 }),
    ordersForVariants: async () => [],
    orderLegacyIdsPresent: async () => new Set<string>(),
    ordersByLegacyIds: async () => [],
    minRealOrderLegacyId: async () => null,
}));
jest.mock('@/lib/membership/keyVolunteer', () => ({
    ...jest.requireActual('@/lib/membership/keyVolunteer'),
    recallSigningRequests: jest.fn().mockResolvedValue(undefined),
}));

const TAG = 'household-keeps-a-lead-test';
const TRIGGER = '"Person_household_keeps_a_lead"';
let seq = 0;
const householdIds: number[] = [];
let boardId: number;
// Row security binds this role, as it does the app's; the superuser of DATABASE_URL skips it.
const dmlClient = asFixtureClient(new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DML_DATABASE_URL }) }));

const req = (url: string, body?: unknown) =>
    new Request(url, { method: 'POST', ...(body === undefined ? {} : { body: JSON.stringify(body) }) }) as unknown as NextRequest;
const idParams = (id: number) => ({ params: Promise.resolve({ id: String(id) }) });

/** A household whose members are created in one transaction, leads first. */
async function household(members: { lead: boolean }[]) {
    return fixtureClient.$transaction(async (tx) => {
        const { id } = await tx.household.create({ data: { name: `${TAG} household ${++seq}` } });
        householdIds.push(id);
        const people = [];
        for (const m of members) {
            seq += 1;
            people.push(await tx.person.create({
                data: { name: `Member ${seq}`, email: `p${seq}-${TAG}@example.com`, isDeclaredAdult: true, isHouseholdLead: m.lead, householdId: id },
            }));
        }
        return { id, people };
    });
}

const archive = (id: number) => fixtureClient.household.update({ where: { id }, data: { archivedAt: new Date() } });

const leadIds = async (householdId: number) =>
    (await prisma.person.findMany({ where: { householdId, isHouseholdLead: true }, select: { id: true }, orderBy: { id: 'asc' } })).map((p) => p.id);

/** Runs `sql` statements in one transaction on a raw connection, as the DML role, and returns the error COMMIT raised, if any. */
async function commitRaw(...sql: string[]): Promise<{ code?: string; message: string } | null> {
    const client = new Client({ connectionString: process.env.DML_DATABASE_URL });
    await client.connect();
    try {
        await client.query('BEGIN');
        for (const s of sql) await client.query(s);
        await client.query('COMMIT');
        return null;
    } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        return err as { code?: string; message: string };
    } finally {
        await client.end();
    }
}

beforeAll(async () => {
    await prisma.$executeRawUnsafe(`ALTER TABLE "Person" ENABLE TRIGGER ${TRIGGER}`);
    const { people: [board] } = await household([{ lead: true }]);
    boardId = board.id;
    await prisma.person.update({ where: { id: boardId }, data: { isBoardMember: true } });
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, email: board.email, isBoardMember: true } });
});

afterAll(async () => {
    await dmlClient.$disconnect();
    await prisma.$executeRawUnsafe(`ALTER TABLE "Person" DISABLE TRIGGER ${TRIGGER}`);
    const people = await prisma.person.findMany({ where: { OR: [{ householdId: { in: householdIds } }, { email: { contains: TAG } }] }, select: { id: true, householdId: true } });
    const ids = people.map((p) => p.id);
    const households = [...new Set([...householdIds, ...people.map((p) => p.householdId)])];
    await prisma.personMerge.deleteMany({ where: { OR: [{ toId: { in: ids } }, { fromId: { in: ids } }] } });
    await prisma.auditLog.deleteMany({ where: { OR: [{ actorId: { in: ids } }, { affectedEntityId: { in: ids }, tableName: 'Person' }] } });
    await prisma.person.deleteMany({ where: { id: { in: ids } } });
    await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: households } });
    await prisma.household.deleteMany({ where: { id: { in: households } } });
});

describe('with the household-lead trigger on, every service path commits', () => {
    it('deletePerson of a member, and of one of two leads', async () => {
        const { id, people: [lead, second, child] } = await household([{ lead: true }, { lead: true }, { lead: false }]);
        await deletePerson(prisma, child.id);
        await deletePerson(prisma, lead.id);
        expect(await leadIds(id)).toEqual([second.id]);
    });

    it('a lead swap inside one transaction', async () => {
        const { id, people: [oldLead, next] } = await household([{ lead: true }, { lead: false }]);
        await prisma.$transaction(async (tx) => {
            await addHouseholdLead(tx, id, next.id);
            await removeHouseholdLead(tx, id, oldLead.id);
        });
        expect(await leadIds(id)).toEqual([next.id]);
    });

    it('a lead swap as two requests: add the next lead, then remove the old one', async () => {
        const { id, people: [oldLead, next] } = await household([{ lead: true }, { lead: false }]);
        await addHouseholdLead(prisma, id, next.id);
        expect(await removeHouseholdLead(prisma, id, oldLead.id)).toMatchObject({ removed: true });
        expect(await leadIds(id)).toEqual([next.id]);
    });

    it('a Board move of a member into another led household, and of a sole lead into a new household', async () => {
        const from = await household([{ lead: true }, { lead: false }]);
        const to = await household([{ lead: true }]);
        const child = from.people[1];
        expect((await movePOST(req(`http://localhost/api/membership-ops/people/${child.id}/household`, { householdId: to.id }), idParams(child.id))).status).toBe(200);
        expect((await prisma.person.findUniqueOrThrow({ where: { id: child.id } })).householdId).toBe(to.id);

        const solo = await household([{ lead: true }]);
        const mover = solo.people[0];
        expect((await movePOST(req(`http://localhost/api/membership-ops/people/${mover.id}/household`, { createNew: true }), idParams(mover.id))).status).toBe(200);
        const moved = await prisma.person.findUniqueOrThrow({ where: { id: mover.id } });
        householdIds.push(moved.householdId);
        expect(moved).toMatchObject({ isHouseholdLead: true });
        expect(moved.householdId).not.toBe(solo.id);
    });

    it('a person merge of a member into the household lead', async () => {
        const { id, people: [lead, duplicate] } = await household([{ lead: true }, { lead: false }]);
        const res = await mergePOST(new Request('http://localhost/api/membership-ops/people/merge', {
            method: 'POST',
            body: JSON.stringify({ keepId: lead.id, mergeId: duplicate.id, fieldChoices: { name: 'keep', identity: 'keep' }, emailChangeReason: 'Same person, duplicate record' }),
        }) as unknown as NextRequest);
        expect(res.status).toBe(200);
        expect(await prisma.person.count({ where: { householdId: id } })).toBe(1);
        expect(await leadIds(id)).toEqual([lead.id]);
    });

    it('archiving a household', async () => {
        const { id } = await household([{ lead: true }, { lead: false }]);
        expect((await archivePOST(req(`http://localhost/api/membership-ops/households/${id}/archive`), idParams(id))).status).toBe(200);
    });
});

describe('the database refuses, at commit, a household with members but no lead', () => {
    it('demoting the only lead fails at COMMIT with check_violation, and nothing changes', async () => {
        const { people: [lead] } = await household([{ lead: true }, { lead: false }]);
        const err = await commitRaw(`UPDATE "Person" SET "isHouseholdLead" = false WHERE id = ${lead.id}`);
        expect(err?.code).toBe('23514');
        expect(err?.message).toMatch(/has members but no lead/);
        expect((await prisma.person.findUniqueOrThrow({ where: { id: lead.id } })).isHouseholdLead).toBe(true);
    });

    it('a member added to a household with no lead fails', async () => {
        const { id } = await fixtureClient.household.create({ data: { name: `${TAG} household ${++seq}` } });
        householdIds.push(id);
        const err = await commitRaw(`INSERT INTO "Person" (name, "householdId") VALUES ('Orphan ${TAG}', ${id})`);
        expect(err?.code).toBe('23514');
        expect(await prisma.person.count({ where: { householdId: id } })).toBe(0);
    });

    it.each(['live', 'archived'])('two commits that each demote one of two leads of a household (%s) take its lock in turn, and the second fails', async (state) => {
        const { id, people: [a, b] } = await household([{ lead: true }, { lead: true }, { lead: false }]);
        if (state === 'archived') await archive(id);
        const holder = new Client({ connectionString: process.env.DATABASE_URL });
        await holder.connect();
        try {
            await holder.query('BEGIN');
            await holder.query(`SELECT id FROM "Household" WHERE id = ${id} FOR UPDATE`);
            const { rows: [{ pid }] } = await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
            const commits = Promise.all([
                commitRaw(`UPDATE "Person" SET "isHouseholdLead" = false WHERE id = ${a.id}`),
                commitRaw(`UPDATE "Person" SET "isHouseholdLead" = false WHERE id = ${b.id}`),
            ]);
            await waitersBehind(prisma, pid, 2);
            await holder.query('ROLLBACK');
            const errors = await commits;
            expect(errors.map((e) => e?.code ?? null).sort()).toEqual(['23514', null]);
        } finally {
            await holder.end();
        }
        expect(await leadIds(id)).toHaveLength(1);
    });

    it('demoting a lead and naming the next one in the same transaction commits', async () => {
        const { id, people: [lead, next] } = await household([{ lead: true }, { lead: false }]);
        const err = await commitRaw(
            `UPDATE "Person" SET "isHouseholdLead" = false WHERE id = ${lead.id}`,
            `UPDATE "Person" SET "isHouseholdLead" = true WHERE id = ${next.id}`,
        );
        expect(err).toBeNull();
        expect(await leadIds(id)).toEqual([next.id]);
    });

    it.each([false, true])('a check that runs mid-transaction leaves the archived-household opt-in as it was (%s)', async (optedIn) => {
        const { id, people: [, member] } = await household([{ lead: true }, { lead: false }]);
        await archive(id);
        const visible = await dmlClient.$transaction(async (tx) => {
            if (optedIn) await includeArchivedHouseholds(tx);
            await tx.person.update({ where: { id: member.id }, data: { isHouseholdLead: true } });
            await tx.$executeRawUnsafe(`SET CONSTRAINTS ${TRIGGER} IMMEDIATE`);
            return tx.household.count({ where: { id } });
        });
        expect(visible).toBe(optedIn ? 1 : 0);
    });
});
