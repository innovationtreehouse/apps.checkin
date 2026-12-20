/**
 * @jest-environment node
 */
/**
 * Concurrency test for INITIAL intake opening. A double-click or two tabs can both
 * pass the "already in flight?" guard; unguarded, both INSERT and leave duplicate
 * INTAKE rows for one Membership.
 * startIntake runs the check+create inside a transaction holding a
 * `SELECT ... FOR UPDATE` lock on the parent Membership row, so the loser blocks
 * until the winner commits, then re-reads under the lock and returns the winner's
 * process instead of inserting a second one. We drive that directly: two
 * concurrent startIntake calls for the same household lead.
 *
 * The FOR UPDATE lock is the guarantee here (the loser returns the existing
 * process, never reaching the INSERT), so this holds whether or not the
 * push-provisioned test DB carries the partial unique index — same as
 * renewalConcurrency. TEST_DB_POOL_MAX=2 (jest.setup.js) puts the two calls on
 * separate connections so the row lock, not $transaction's own serialization, is
 * what's exercised.
 */

import { ensureHouseholdMembership } from '@/lib/membership/householdStatus';
import { startIntake } from '@/lib/membership/intake';
import { IN_FLIGHT_INITIAL_STATUSES } from '@/lib/membership/phases';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { setMembershipYearBoundary } from '@/test-helpers/boardSettings';
import { deleteMembershipsWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';

const TAG = 'intake-concurrency-test';

/** Waits until another backend in this database is waiting on a lock. */
async function waitForBlockedBackend(tx: Pick<typeof prisma, '$queryRaw'>) {
    for (let i = 0; i < 100; i++) {
        // Postgres caches pg_stat_activity for the transaction unless the snapshot is cleared.
        await tx.$queryRaw`SELECT pg_stat_clear_snapshot()::text`;
        const [{ blocked }] = await tx.$queryRaw<{ blocked: number }[]>`
            SELECT count(*)::int AS blocked FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        if (blocked > 0) return;
        await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('The loser never blocked on the winner\'s uncommitted row.');
}

async function wipe() {
    const hhs = await prisma.household.findMany({ where: { name: { contains: TAG } }, select: { id: true } });
    const ids = hhs.map((h) => h.id);
    if (ids.length) {
        await deleteProcessesWithDependents(fixtureClient, { where: { orgMembership: { householdId: { in: ids } } } });
        await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: ids } });
        await prisma.person.deleteMany({ where: { householdId: { in: ids } } });
        await prisma.household.deleteMany({ where: { id: { in: ids } } });
    }
}

describe('intake start concurrency', () => {
    let leadId = 0;
    let householdId = 0;

    let restoreBoardSettings: () => Promise<void> = async () => {};

    beforeAll(async () => {
        await wipe();
        restoreBoardSettings = await setMembershipYearBoundary();
        const hh = await prisma.household.create({ data: { name: `Family ${TAG}` } });
        householdId = hh.id;
        const lead = await fixtureClient.person.create({ data: { name: 'Lead', email: `lead-${TAG}@ex.com`, householdId: hh.id } });
        leadId = lead.id;
        await prisma.person.update({ where: { id: lead.id }, data: { isHouseholdLead: true, isDeclaredAdult: true } });
    });

    afterAll(async () => {
        await wipe();
        await restoreBoardSettings();
    });

    it('two concurrent startIntake calls yield exactly one in-flight INITIAL process', async () => {
        const results = await Promise.all([startIntake(leadId), startIntake(leadId)]);

        // Both return the SAME winning process — the loser re-checked under the lock.
        expect(results[0].id).toBe(results[1].id);

        const inflight = await prisma.orgMembershipProcess.findMany({
            where: { orgMembership: { householdId }, kind: 'INITIAL', status: { in: IN_FLIGHT_INITIAL_STATUSES } },
            select: { id: true },
        });
        expect(inflight).toHaveLength(1); // no duplicate from the loser

        // Exactly one CREATE audit row for the winner — no orphan from the loser.
        const created = await prisma.auditLog.count({
            where: { tableName: 'OrgMembershipProcess', action: 'CREATE', affectedEntityId: results[0].id },
        });
        expect(created).toBe(1);
    });

    it('a transaction that loses the race to create the membership row reads the winner and stays usable', async () => {
        const hh = await prisma.household.create({ data: { name: `Race ${TAG}` } });
        let inserted = () => {};
        const winnerInserted = new Promise<void>((resolve) => { inserted = resolve; });

        // The winner commits only once the loser's insert is waiting on its uncommitted row.
        const winner = prisma.$transaction(async (tx) => {
            const row = await ensureHouseholdMembership(tx, hh.id);
            inserted();
            await waitForBlockedBackend(tx);
            return row;
        }, { timeout: 15_000 });
        await winnerInserted;
        const loser = prisma.$transaction(async (tx) => {
            const row = await ensureHouseholdMembership(tx, hh.id);
            return { row, stillUsable: await tx.orgMembership.count({ where: { householdId: hh.id } }) };
        });

        const [won, lost] = await Promise.all([winner, loser]);
        expect(lost.row.id).toBe(won.id);
        expect(lost.stillUsable).toBe(1);
    });

    it('returns an existing row unchanged', async () => {
        const hh = await prisma.household.create({ data: { name: `Existing ${TAG}` } });
        const existing = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: hh.id, status: 'DENIED' } });

        await expect(ensureHouseholdMembership(prisma, hh.id)).resolves.toEqual({ id: existing.id, status: 'DENIED' });
        await expect(prisma.orgMembership.findUniqueOrThrow({ where: { id: existing.id } })).resolves.toEqual(existing);
    });
});
