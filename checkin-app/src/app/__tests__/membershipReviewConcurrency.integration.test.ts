/**
 * @jest-environment node
 */
/**
 * Concurrency test for attest(): two reviewers attesting the same check review at
 * the same time must serialize on the FOR UPDATE lock so the review clears exactly
 * once (no double clearance / double background-date stamp), and a clearing approval
 * and a rejection never both land, and two rejections end the person's check date once. Guards the check-then-act window in
 * lib/membership/review.ts.
 */

import { attest, ReviewError } from '@/lib/membership/review';
import { normalizeAuditData } from '@/lib/auditPayload';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { roleRows } from '@/lib/dev/fixtureRoles';
import { deleteMembershipsWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';
import { applicationTracks } from '@/test-helpers/applicationTracks';
import { Client } from 'pg';

jest.mock('@/lib/email', () => ({
    sendEmail: jest.fn().mockResolvedValue(true),
    runPaced: (tasks: Array<() => Promise<unknown>>) => Promise.all(tasks.map((t) => t())),
}));

const TAG = 'review-concurrency-test';

/** A background-check reviewer in their own (distinct) household. */
async function makeReviewer(label: string): Promise<number> {
    const r = await fixtureClient.person.create({
        data: {
            email: `${label}-${TAG}@example.com`,
            name: label,
            isBackgroundCheckReviewer: true,
            roles: roleRows({ isBackgroundCheckReviewer: true }),
            isHouseholdLead: true,
            household: { create: { name: `${label} HH ${TAG}` } },
        },
    });
    return r.id;
}

/** A fresh applicant household and a check review of its lead, awaiting review. */
async function makePendingProcess(): Promise<{ processId: number; leadId: number }> {
    const hh = await prisma.household.create({ data: { name: `Applicant ${TAG}` } });
    const lead = await fixtureClient.person.create({ data: { name: `Applicant Lead ${TAG}`, householdId: hh.id, isHouseholdLead: true } });
    const proc = await fixtureClient.orgMembershipProcess.create({
        data: { kind: 'PERSON_BG', subjectPersonId: lead.id, requestedForHouseholdId: hh.id, ...applicationTracks('PERSON_BG', 'PENDING_BG_REVIEW'), bgConsentAt: new Date() },
    });
    return { processId: proc.id, leadId: lead.id };
}

/** Waits until `count` other backends of this database are waiting on a row lock. */
async function waitForBlocked(holder: Client, count: number) {
    for (let i = 0; i < 200; i++) {
        // Postgres caches pg_stat_activity for the transaction unless the snapshot is cleared.
        await holder.query('SELECT pg_stat_clear_snapshot()');
        const { rows } = await holder.query<{ blocked: number }>(
            `SELECT count(*)::int AS blocked FROM pg_stat_activity
             WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'`,
        );
        if (rows[0].blocked >= count) return;
        await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`Never saw ${count} backends waiting on a lock.`);
}

/** Holds the review's row on an outside connection until `first` and then `second` wait, so they decide in that order. */
async function decideInOrder(processId: number, first: () => Promise<unknown>, second: () => Promise<unknown>) {
    const holder = new Client({ connectionString: process.env.DATABASE_URL });
    await holder.connect();
    const racers: Promise<unknown>[] = [];
    try {
        await holder.query('BEGIN');
        await holder.query('SELECT id FROM "OrgMembershipProcess" WHERE id = $1 FOR UPDATE', [processId]);
        for (const start of [first, second]) {
            const racer = start();
            racer.catch(() => {});
            racers.push(racer);
            await waitForBlocked(holder, racers.length);
        }
        await holder.query('COMMIT');
    } finally {
        await holder.end();
    }
    return Promise.allSettled(racers);
}

async function wipe() {
    const hhs = await prisma.household.findMany({
        where: { OR: [{ name: { contains: TAG } }, { householdMembers: { some: { email: { contains: TAG } } } }] },
        select: { id: true },
    });
    const ids = hhs.map((h) => h.id);
    if (ids.length) {
        const processes = { OR: [{ orgMembership: { householdId: { in: ids } } }, { requestedForHouseholdId: { in: ids } }] };
        await prisma.backgroundCheckAttestation.deleteMany({ where: { process: processes } });
        await deleteProcessesWithDependents(fixtureClient, { where: processes });
        await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: ids } });
        await prisma.person.deleteMany({ where: { householdId: { in: ids } } });
        await prisma.household.deleteMany({ where: { id: { in: ids } } });
    }
    await prisma.person.deleteMany({ where: { email: { contains: TAG } } });
}

describe('attest() concurrency', () => {
    let revA: number, revB: number, revC: number;

    beforeAll(async () => {
        await wipe();
        revA = await makeReviewer('RevA');
        revB = await makeReviewer('RevB');
        revC = await makeReviewer('RevC');
    });

    afterAll(async () => {
        await wipe();
        await prisma.$disconnect();
    });

    it('two concurrent APPROVEs clear the review exactly once', async () => {
        const { processId, leadId } = await makePendingProcess();

        // One approval already on record; two more reviewers attest concurrently.
        // Without the lock, both could read 1 prior APPROVE and both clear (double
        // background-date stamp). The FOR UPDATE lock serializes them so the loser
        // re-reads a cleared review and bails with wrong_phase.
        await attest(revA, processId, { result: 'APPROVE', subjectPersonIds: [leadId] });

        const [b, c] = await Promise.allSettled([
            attest(revB, processId, { result: 'APPROVE', subjectPersonIds: [leadId] }),
            attest(revC, processId, { result: 'APPROVE', subjectPersonIds: [leadId] }),
        ]);

        const statuses = [b, c].map((r) => (r.status === 'fulfilled' ? (r.value as { status: string }).status : (r.reason as ReviewError).code));
        expect(statuses.filter((s) => s === 'ACTIVE')).toHaveLength(1);
        expect(statuses.filter((s) => s === 'wrong_phase')).toHaveLength(1);

        // The winner is whichever attest returned ACTIVE — its id is what the clearance audit must carry.
        const winner = b.status === 'fulfilled' && (b.value as { status: string }).status === 'ACTIVE' ? revB : revC;

        const proc = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
        expect(proc?.status).toBe('ACTIVE');

        // The loser created no attestation (it threw before the create): 2 total, not 3.
        const attestations = await prisma.backgroundCheckAttestation.count({ where: { processId } });
        expect(attestations).toBe(2);

        // The clearance ran exactly once → exactly one ACTIVE audit row, stamped with the winner's id.
        const audits = await prisma.auditLog.findMany({ where: { tableName: 'OrgMembershipProcess', affectedEntityId: processId }, select: { newData: true, actorId: true } });
        const advances = audits.filter((a) => JSON.stringify(normalizeAuditData(a.newData)).includes('"status":"ACTIVE"'));
        expect(advances).toHaveLength(1);
        expect(advances[0].actorId).toBe(winner); // not revA (prior approver) nor the loser
    });

    // One approval is on record, so the racing approval would clear the person and the rejection would block them.
    it.each([
        ['the approval', 'APPROVE', 'ACTIVE'],
        ['the rejection', 'REJECT', 'BLOCKED'],
    ] as const)('an approval racing a rejection never lands both: when %s is first, only it lands', async (_label, winner, status) => {
        const { processId, leadId } = await makePendingProcess();
        await attest(revA, processId, { result: 'APPROVE', subjectPersonIds: [leadId] });

        const approve = () => attest(revB, processId, { result: 'APPROVE', subjectPersonIds: [leadId] });
        const reject = () => attest(revC, processId, { result: 'REJECT', subjectPersonIds: [leadId] });
        const [first, second] = winner === 'APPROVE'
            ? await decideInOrder(processId, approve, reject)
            : await decideInOrder(processId, reject, approve);

        expect(first).toMatchObject({ status: 'fulfilled', value: { status } });
        expect(second).toMatchObject({ status: 'rejected', reason: { code: 'wrong_phase' } });

        const review = await prisma.orgMembershipProcess.findUniqueOrThrow({
            where: { id: processId },
            include: { attestations: { orderBy: { id: 'asc' }, select: { reviewerId: true, result: true } } },
        });
        expect(review.status).toBe(status);
        expect(review.attestations).toEqual([
            { reviewerId: revA, result: 'APPROVE' },
            { reviewerId: winner === 'APPROVE' ? revB : revC, result: winner },
        ]);
        const { lastBackgroundCheck } = await prisma.person.findUniqueOrThrow({ where: { id: leadId } });
        expect(lastBackgroundCheck !== null).toBe(winner === 'APPROVE');
    });

    // Nothing is on record, so both decisions land and the order they commit in must not matter.
    it.each([
        ['two rejections', 'REJECT', 'REJECT', null],
        ['a rejection, then an approval', 'REJECT', 'APPROVE', '2026-06-01'],
        ['an approval, then a rejection', 'APPROVE', 'REJECT', '2026-06-01'],
    ] as const)('%s at the same moment both land, with one clear result', async (_label, one, two, dateAfter) => {
        const { processId, leadId } = await makePendingProcess();
        await fixtureClient.person.update({ where: { id: leadId }, data: { lastBackgroundCheck: new Date('2026-06-01T00:00:00.000Z') } });

        const landed = await decideInOrder(processId, () => attest(revB, processId, { result: one }), () => attest(revC, processId, { result: two }));
        expect(landed.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);

        const review = await prisma.orgMembershipProcess.findUniqueOrThrow({
            where: { id: processId },
            include: { attestations: { orderBy: { id: 'asc' }, select: { reviewerId: true, result: true } } },
        });
        expect(review.status).toBe('BLOCKED');
        expect(review.attestations).toEqual([{ reviewerId: revB, result: one }, { reviewerId: revC, result: two }]);
        const { lastBackgroundCheck } = await prisma.person.findUniqueOrThrow({ where: { id: leadId } });
        expect(lastBackgroundCheck?.toISOString().slice(0, 10) ?? null).toBe(dateAfter);

        await expect(attest(revA, processId, { result: 'REJECT' })).rejects.toMatchObject({ code: 'wrong_phase' });
    });

    it('a REJECT audit carries the rejecting reviewer\'s id, not another reviewer\'s', async () => {
        const { processId } = await makePendingProcess();
        // revB rejects; revA never touches this process.
        await attest(revB, processId, { result: 'REJECT' });

        const blocked = await prisma.auditLog.findFirst({ where: { tableName: 'OrgMembershipProcess', affectedEntityId: processId }, orderBy: { id: 'desc' } });
        expect(JSON.stringify(normalizeAuditData(blocked?.newData))).toContain('"status":"BLOCKED"');
        expect(blocked?.actorId).toBe(revB);
        expect(blocked?.actorId).not.toBe(revA);
    });
});
