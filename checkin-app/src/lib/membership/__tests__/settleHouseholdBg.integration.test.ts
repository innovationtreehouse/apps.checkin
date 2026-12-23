/**
 * @jest-environment node
 */
/**
 * settleHouseholdBg against a real database: a household's open application moves
 * only on its people's check standing.
 */
import type { OrgMembershipProcessStatus } from '@/generated/prisma/client';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { blockedByCheckReview, releaseDepartedRejection, settleHouseholdBg } from '@/lib/membership/settleHouseholdBg';
import { boardResetReview } from '@/lib/membership/review';
import { markContractSigned } from '@/lib/membership/external';
import { SELF_GRANT_REFUSAL_TABLE } from '@/lib/membership/selfGrantGuard';
import { snapshotBoardSettings } from '@/test-helpers/boardSettings';
import { notifyBoardPaidReject, notifyBoardSettleStuck } from '@/lib/membership/boardAlerts';
import { recordUnreportedReversalOnProcess } from '@/lib/finance/reconcile/liveOrder';
import { notRenewingTargetYear } from '@/lib/membership/notRenewing';
import { computeRecipientSnapshot } from '@/lib/outreach/recipients';
import { orgToday } from '@/lib/appSettings';
import { Client } from 'pg';

import { TEST_MEMBERSHIP_YEAR } from '@/test-helpers/membershipYear';
import { deleteMembershipsWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';
import { applicationTracks } from '@/test-helpers/applicationTracks';
jest.mock('@/lib/email', () => ({ runPaced: (tasks: Array<() => Promise<unknown>>) => Promise.all(tasks.map((t) => t())), sendEmail: jest.fn().mockResolvedValue(true) }));
jest.mock('@/lib/finance/reconcile/liveOrder', () => ({
    recordUnreportedReversal: jest.fn().mockResolvedValue(undefined),
    recordUnreportedReversalOnProcess: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('@/lib/membership/boardAlerts', () => ({ notifyBoardPaidReject: jest.fn().mockResolvedValue([]), enqueueBoardPaymentException: jest.fn().mockResolvedValue([]), notifyBoardSettleStuck: jest.fn().mockResolvedValue([]) }));

const TAG = 'settle-household-bg-test';
const FRESH = new Date();
const EXPIRED = new Date('2000-01-01T00:00:00Z');

let seq = 0;
let restoreBoardSettings: () => Promise<void> = async () => {};

async function family(opts: { leadCheck?: Date | null; otherCheck?: Date | null; membership?: 'NONE' | 'DENIED' | 'ACTIVE' | 'REVOKED' } = {}) {
    const n = seq++;
    const household = await prisma.household.create({ data: { name: `${TAG} ${n}` } });
    const lead = await fixtureClient.person.create({ data: { name: `Lead ${n}`, email: `lead-${n}-${TAG}@example.com`, householdId: household.id, isHouseholdLead: true, lastBackgroundCheck: opts.leadCheck === undefined ? FRESH : opts.leadCheck } });
    const other = await fixtureClient.person.create({ data: { name: `Adult ${n}`, email: `adult-${n}-${TAG}@example.com`, householdId: household.id, lastBackgroundCheck: opts.otherCheck ?? null } });
    const membership = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: household.id, status: opts.membership ?? 'NONE' } });
    return { householdId: household.id, leadId: lead.id, otherId: other.id, orgMembershipId: membership.id };
}

/** Steps before the agreement is signed; every later step has its signature, as the external advance requires. */
const UNSIGNED_STEPS: readonly OrgMembershipProcessStatus[] = ['INTAKE', 'PENDING_RENEWAL', 'PENDING_EXTERNAL_ACTION'];

async function application(orgMembershipId: number, status: OrgMembershipProcessStatus, extra: { paidAt?: Date; kind?: 'INITIAL' | 'RENEWAL' } = {}) {
    const contractSignedAt = UNSIGNED_STEPS.includes(status) ? null : new Date();
    const p = await prisma.orgMembershipProcess.create({ data: { orgMembershipId, kind: extra.kind ?? 'INITIAL', membershipYear: TEST_MEMBERSHIP_YEAR, status, contractSignedAt, bgConsentAt: new Date(), paidAt: extra.paidAt ?? null } });
    return p.id;
}

async function checkReview(personId: number, status: OrgMembershipProcessStatus, sentBack?: 'board reset' | 'rejector changed to approve') {
    const p = await fixtureClient.orgMembershipProcess.create({ data: { kind: 'PERSON_BG', subjectPersonId: personId, ...applicationTracks('PERSON_BG', status), bgConsentAt: new Date() } });
    if (sentBack) await sendBack(p.id, sentBack);
    return p.id;
}

async function sendBack(reviewId: number, action: 'board reset' | 'rejector changed to approve', from: OrgMembershipProcessStatus = 'BLOCKED') {
    await fixtureClient.orgMembershipProcess.update({ where: { id: reviewId }, data: applicationTracks('PERSON_BG', 'PENDING_BG_REVIEW') });
    await prisma.auditLog.create({ data: { actorId: 0, action: 'EDIT', tableName: 'OrgMembershipProcess', affectedEntityId: reviewId, oldData: { status: from }, newData: { status: 'PENDING_BG_REVIEW', action } } });
}

/**
 * The wrong-person reset of a review `householdId` asked for: the review returns to no
 * subject, then a reviewer names `personId`.
 */
async function renameSubject(reviewId: number, householdId: number, personId: number) {
    await fixtureClient.orgMembershipProcess.update({ where: { id: reviewId }, data: { ...applicationTracks('PERSON_BG', 'PENDING_BG_REVIEW'), requestedForHouseholdId: householdId, subjectPersonId: null } });
    await prisma.auditLog.create({ data: { actorId: 0, action: 'EDIT', tableName: 'OrgMembershipProcess', affectedEntityId: reviewId, oldData: { status: 'BLOCKED' }, newData: { status: 'PENDING_BG_REVIEW', action: 'board reset', subjectPersonId: null } } });
    await prisma.orgMembershipProcess.update({ where: { id: reviewId }, data: { subjectPersonId: personId } });
}

/** A restore's close and the Board's Reopen of a BLOCKED application, with the audit rows archive.ts writes. */
async function closeAndReopen(id: number) {
    await prisma.orgMembershipProcess.update({ where: { id }, data: { status: 'ARCHIVED', archivedFromStatus: 'BLOCKED' } });
    await prisma.auditLog.create({ data: { actorId: 0, action: 'EDIT', tableName: 'OrgMembershipProcess', affectedEntityId: id, oldData: { status: 'BLOCKED' }, newData: { status: 'ARCHIVED', reason: 'household archived' } } });
    await prisma.orgMembershipProcess.update({ where: { id }, data: { status: 'BLOCKED', archivedFromStatus: null } });
    await prisma.auditLog.create({ data: { actorId: 0, action: 'EDIT', tableName: 'OrgMembershipProcess', affectedEntityId: id, oldData: { status: 'ARCHIVED' }, newData: { status: 'BLOCKED', unarchived: true } } });
}

const row = (id: number) => prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id } });

/** Waits until another backend of this database is waiting on a row lock. */
async function waitForBlocked(holder: Client) {
    for (let i = 0; i < 200; i++) {
        // Postgres caches pg_stat_activity for the transaction unless the snapshot is cleared.
        await holder.query('SELECT pg_stat_clear_snapshot()');
        const { rows } = await holder.query<{ blocked: number }>(
            `SELECT count(*)::int AS blocked FROM pg_stat_activity
             WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'`,
        );
        if (rows[0].blocked >= 1) return;
        await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('Never saw a backend waiting on a lock.');
}

/**
 * Holds `householdId`'s row on an outside connection and moves `personId` into it, or into
 * `toHouseholdId`, uncommitted, until `act` waits on the row: `act`'s first check passes, and
 * only its re-check under the lock sees the move.
 */
async function moveWhileWaiting<T>(householdId: number, personId: number, act: () => Promise<T>, toHouseholdId = householdId): Promise<T> {
    const holder = new Client({ connectionString: process.env.DATABASE_URL });
    await holder.connect();
    let result!: Promise<T>;
    try {
        await holder.query('BEGIN');
        await holder.query('SELECT id FROM "Household" WHERE id = $1 FOR UPDATE', [householdId]);
        await holder.query('UPDATE "Person" SET "householdId" = $1 WHERE id = $2', [toHouseholdId, personId]);
        result = act();
        result.catch(() => {});
        await waitForBlocked(holder);
        await holder.query('COMMIT');
    } finally {
        await holder.end();
    }
    return result;
}

async function wipe() {
    const households = await prisma.household.findMany({ where: { name: { startsWith: TAG } }, select: { id: true } });
    const ids = households.map((h) => h.id);
    const people = await prisma.person.findMany({ where: { email: { contains: TAG } }, select: { id: true } });
    const personIds = people.map((p) => p.id);
    const processes = await prisma.orgMembershipProcess.findMany({ where: { OR: [{ orgMembership: { householdId: { in: ids } } }, { subjectPersonId: { in: personIds } }, { requestedForHouseholdId: { in: ids } }] }, select: { id: true } });
    const processIds = processes.map((p) => p.id);
    const memberships = await prisma.orgMembership.findMany({ where: { householdId: { in: ids } }, select: { id: true } });
    await prisma.backgroundCheckAttestation.deleteMany({ where: { processId: { in: processIds } } });
    await prisma.auditLog.deleteMany({ where: { OR: [{ tableName: 'OrgMembershipProcess', affectedEntityId: { in: processIds } }, { tableName: 'OrgMembership', affectedEntityId: { in: memberships.map((m) => m.id) } }, { tableName: SELF_GRANT_REFUSAL_TABLE, actorId: { in: personIds } }] } });
    await prisma.paymentException.deleteMany({ where: { processId: { in: processIds } } });
    await deleteProcessesWithDependents(fixtureClient, { where: { id: { in: processIds } } });
    await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: ids } });
    await prisma.person.deleteMany({ where: { id: { in: personIds } } });
    await prisma.household.deleteMany({ where: { id: { in: ids } } });
}

beforeAll(async () => {
    restoreBoardSettings = await snapshotBoardSettings();
    await prisma.boardSettings.upsert({
        where: { id: 1 },
        create: { id: 1, orgMembershipYearBoundary: new Date('2000-09-01T00:00:00Z'), bgRecheckMonths: 29 },
        update: { orgMembershipYearBoundary: new Date('2000-09-01T00:00:00Z'), bgRecheckMonths: 29 },
    });
    await wipe();
});

afterAll(async () => {
    await wipe();
    await restoreBoardSettings();
    await prisma.$disconnect();
});

beforeEach(() => jest.mocked(notifyBoardPaidReject).mockClear());

describe('settleHouseholdBg — clearing', () => {
    it('does nothing for a household with no open application', async () => {
        const f = await family();
        expect(await settleHouseholdBg(f.householdId)).toEqual([]);
    });

    it('stamps a waiting unpaid application cleared and leaves its step', async () => {
        const f = await family();
        const id = await application(f.orgMembershipId, 'PENDING_PAYMENT');
        expect(await settleHouseholdBg(f.householdId)).toEqual(['cleared']);
        const p = await row(id);
        expect(p.status).toBe('PENDING_PAYMENT');
        expect(p.bgClearedAt).not.toBeNull();
    });

    it('stamps an application at the external step without moving it', async () => {
        const f = await family();
        const id = await application(f.orgMembershipId, 'PENDING_EXTERNAL_ACTION');
        expect(await settleHouseholdBg(f.householdId)).toEqual(['cleared']);
        const p = await row(id);
        expect(p.bgClearedAt).not.toBeNull();
        expect(p.status).toBe('PENDING_EXTERNAL_ACTION'); // agreement unsigned
    });

    it('activates a paid application held on its check, and the household with it', async () => {
        const f = await family();
        const id = await application(f.orgMembershipId, 'PENDING_BG_CLEARANCE', { paidAt: new Date(), kind: 'RENEWAL' });
        expect(await settleHouseholdBg(f.householdId)).toEqual(['cleared']);
        expect((await row(id)).status).toBe('ACTIVE');
        expect((await prisma.orgMembership.findUniqueOrThrow({ where: { id: f.orgMembershipId } })).status).toBe('ACTIVE');
    });

    it("stamps a joining household's member-since with the day its application opened, with an audit row", async () => {
        const f = await family();
        const id = await application(f.orgMembershipId, 'PENDING_BG_CLEARANCE', { paidAt: new Date() });
        const { createdAt } = await row(id);

        expect(await settleHouseholdBg(f.householdId)).toEqual(['cleared']);

        expect((await row(id)).status).toBe('ACTIVE');
        const joined = await orgToday(createdAt);
        expect((await prisma.orgMembership.findUniqueOrThrow({ where: { id: f.orgMembershipId } })).memberSince).toEqual(joined);
        const stamps = (await prisma.auditLog.findMany({ where: { tableName: 'OrgMembership', affectedEntityId: f.orgMembershipId } }))
            .filter((r) => typeof r.newData === 'object' && r.newData !== null && 'memberSince' in r.newData);
        expect(stamps).toHaveLength(1);
        expect(stamps[0].newData).toEqual({ memberSince: joined.toISOString(), reason: `joining application #${id} activated` });
        expect(stamps[0].actorSystem).toBe('system:membership-bg-settle');
    });

    it("leaves an active household's member-since alone when its renewal activates", async () => {
        const f = await family({ membership: 'ACTIVE' });
        await application(f.orgMembershipId, 'PENDING_BG_CLEARANCE', { paidAt: new Date(), kind: 'RENEWAL' });

        expect(await settleHouseholdBg(f.householdId)).toEqual(['cleared']);

        expect((await prisma.orgMembership.findUniqueOrThrow({ where: { id: f.orgMembershipId } })).memberSince).toEqual(new Date('2026-01-01'));
    });

    it('moves an unpaid application held in review on to payment', async () => {
        const f = await family();
        const id = await application(f.orgMembershipId, 'PENDING_BG_REVIEW');
        expect(await settleHouseholdBg(f.householdId)).toEqual(['cleared']);
        expect((await row(id)).status).toBe('PENDING_PAYMENT');
    });

    it('does not clear on an expired lead check, nor on a cleared non-lead alone', async () => {
        const f = await family({ leadCheck: EXPIRED, otherCheck: FRESH });
        const id = await application(f.orgMembershipId, 'PENDING_PAYMENT');
        expect(await settleHouseholdBg(f.householdId)).toEqual([]);
        expect((await row(id)).bgClearedAt).toBeNull();
    });

    it('holds the clearance while an adult\'s review is reset and waiting, without blocking', async () => {
        const f = await family();
        await checkReview(f.otherId, 'BLOCKED', 'board reset');
        const id = await application(f.orgMembershipId, 'PENDING_PAYMENT');
        expect(await settleHouseholdBg(f.householdId)).toEqual([]);
        const p = await row(id);
        expect(p.status).toBe('PENDING_PAYMENT');
        expect(p.bgClearedAt).toBeNull();
    });

    it('clears when an adult\'s review was reset from an approval, not a rejection', async () => {
        const f = await family();
        const reviewId = await checkReview(f.otherId, 'PENDING_BG_REVIEW');
        await sendBack(reviewId, 'board reset', 'PENDING_BG_REVIEW');
        const id = await application(f.orgMembershipId, 'PENDING_PAYMENT');
        expect(await settleHouseholdBg(f.householdId)).toEqual(['cleared']);
        expect((await row(id)).bgClearedAt).not.toBeNull();
    });

    it('does not carry a reset rejection onto the next person named on that review', async () => {
        const f = await family();
        const elsewhere = await family();
        const reviewId = await checkReview(elsewhere.otherId, 'BLOCKED', 'board reset');
        await renameSubject(reviewId, elsewhere.householdId, f.otherId);
        const id = await application(f.orgMembershipId, 'PENDING_PAYMENT');
        expect(await settleHouseholdBg(f.householdId)).toEqual(['cleared']);
        expect((await row(id)).bgClearedAt).not.toBeNull();
    });

    const unnamedReview = (householdId: number) =>
        fixtureClient.orgMembershipProcess.create({ data: { kind: 'PERSON_BG', requestedForHouseholdId: householdId, ...applicationTracks('PERSON_BG', 'PENDING_BG_REVIEW'), bgConsentAt: new Date() } });

    it('holds the clearance while a review requested for the household names nobody yet and no lead is cleared', async () => {
        const f = await family({ leadCheck: null });
        await unnamedReview(f.householdId);
        const id = await application(f.orgMembershipId, 'PENDING_PAYMENT');
        expect(await settleHouseholdBg(f.householdId)).toEqual([]);
        expect((await row(id)).bgClearedAt).toBeNull();
    });

    it('closes the unnamed review once a lead has cleared without it, and clears the application', async () => {
        const f = await family();
        const review = await unnamedReview(f.householdId);
        const id = await application(f.orgMembershipId, 'PENDING_PAYMENT');
        expect(await settleHouseholdBg(f.householdId)).toEqual(['cleared']);
        expect((await row(id)).bgClearedAt).not.toBeNull();
        expect((await row(review.id)).status).toBe('ARCHIVED');
        const audit = await prisma.auditLog.findFirstOrThrow({ where: { tableName: 'OrgMembershipProcess', affectedEntityId: review.id }, orderBy: { id: 'desc' } });
        expect(audit.newData).toMatchObject({ status: 'ARCHIVED', action: 'closed: a lead cleared without it', applicationId: id });
    });

    it('keeps an unnamed review that still carries a rejection, and the application waits for its decision', async () => {
        const f = await family();
        const review = await unnamedReview(f.householdId);
        await prisma.auditLog.create({ data: { actorId: 0, action: 'EDIT', tableName: 'OrgMembershipProcess', affectedEntityId: review.id, oldData: { status: 'BLOCKED', subjectPersonId: f.otherId }, newData: { status: 'PENDING_BG_REVIEW', action: 'board reset', subjectPersonId: null } } });
        const id = await application(f.orgMembershipId, 'PENDING_PAYMENT');
        expect(await settleHouseholdBg(f.householdId)).toEqual([]);
        expect((await row(id)).bgClearedAt).toBeNull();
        expect((await row(review.id)).status).toBe('PENDING_BG_REVIEW');
    });

    it("opens no review while a lead's own review is under way", async () => {
        const f = await family({ leadCheck: null });
        await checkReview(f.leadId, 'PENDING_BG_REVIEW');
        await application(f.orgMembershipId, 'PENDING_PAYMENT');
        expect(await settleHouseholdBg(f.householdId)).toEqual([]);
        expect(await prisma.orgMembershipProcess.count({ where: { requestedForHouseholdId: f.householdId } })).toBe(0);
    });

    it("opens no review for the household while someone is disputed, nor once the dispute settles with no lead cleared, whatever the application's own bgConsentAt", async () => {
        const f = await family({ leadCheck: null });
        const reviewId = await checkReview(f.otherId, 'BLOCKED', 'board reset');
        const id = await application(f.orgMembershipId, 'PENDING_PAYMENT');
        expect(await settleHouseholdBg(f.householdId)).toEqual([]);

        await fixtureClient.orgMembershipProcess.update({ where: { id: reviewId }, data: { ...applicationTracks('PERSON_BG', 'ACTIVE'), bgClearedAt: new Date() } });
        await fixtureClient.person.update({ where: { id: f.otherId }, data: { lastBackgroundCheck: new Date() } });
        expect(await settleHouseholdBg(f.householdId)).toEqual([]);
        expect(await prisma.orgMembershipProcess.count({ where: { requestedForHouseholdId: f.householdId } })).toBe(0);
        expect((await row(id)).bgClearedAt).toBeNull();
    });

    it('holds the clearance after a change to approve was undone', async () => {
        const f = await family();
        await checkReview(f.leadId, 'BLOCKED', 'rejector changed to approve');
        const id = await application(f.orgMembershipId, 'PENDING_PAYMENT');
        expect(await settleHouseholdBg(f.householdId)).toEqual([]);
        expect((await row(id)).bgClearedAt).toBeNull();
    });
});

describe('settleHouseholdBg — blocking and resuming', () => {
    it('blocks an open application when a non-lead adult\'s review is rejected, naming the review', async () => {
        const f = await family();
        const reviewId = await checkReview(f.otherId, 'BLOCKED');
        const id = await application(f.orgMembershipId, 'PENDING_BG_CLEARANCE', { paidAt: new Date() });
        expect(await settleHouseholdBg(f.householdId)).toEqual(['blocked', 'paidReject']);
        expect((await row(id)).status).toBe('BLOCKED');
        const audit = await prisma.auditLog.findFirstOrThrow({ where: { tableName: 'OrgMembershipProcess', affectedEntityId: id }, orderBy: { id: 'desc' } });
        expect(audit.newData).toMatchObject({ status: 'BLOCKED', blockingReviewIds: [reviewId] });
        expect(notifyBoardPaidReject).toHaveBeenCalledWith(expect.anything(), id);
    });

    it('drops an earlier clearance when a blocked application resumes, so payment cannot activate it', async () => {
        const f = await family();
        const id = await application(f.orgMembershipId, 'PENDING_PAYMENT');
        expect(await settleHouseholdBg(f.householdId)).toEqual(['cleared']);
        expect((await row(id)).bgClearedAt).not.toBeNull();

        const reviewId = await checkReview(f.otherId, 'BLOCKED');
        expect(await settleHouseholdBg(f.householdId)).toEqual(['blocked']);
        await sendBack(reviewId, 'board reset');
        expect(await settleHouseholdBg(f.householdId)).toEqual(['resumed']);
        const p = await row(id);
        expect(p.status).toBe('PENDING_EXTERNAL_ACTION');
        expect(p.bgClearedAt).toBeNull();
    });

    it('resumes and clears in one pass once the rejected adult has left and a lead is cleared', async () => {
        const f = await family();
        const reviewId = await checkReview(f.otherId, 'BLOCKED');
        const id = await application(f.orgMembershipId, 'PENDING_PAYMENT');
        await settleHouseholdBg(f.householdId);
        const elsewhere = await prisma.household.create({ data: { name: `${TAG} elsewhere ${seq++}` } });
        await fixtureClient.person.update({ where: { id: f.otherId }, data: { householdId: elsewhere.id, isHouseholdLead: true } });
        await sendBack(reviewId, 'board reset');
        expect(await settleHouseholdBg(f.householdId)).toEqual(['resumed', 'cleared']);
        expect((await row(id)).bgClearedAt).not.toBeNull();
    });

    it('resumes once the rejection is reset, and clears only when the person clears', async () => {
        const f = await family();
        const reviewId = await checkReview(f.otherId, 'BLOCKED');
        const id = await application(f.orgMembershipId, 'PENDING_PAYMENT');
        expect(await settleHouseholdBg(f.householdId)).toEqual(['blocked']);

        await sendBack(reviewId, 'board reset');
        expect(await settleHouseholdBg(f.householdId)).toEqual(['resumed']);
        let p = await row(id);
        expect(p.status).toBe('PENDING_EXTERNAL_ACTION');
        expect(p.bgClearedAt).toBeNull();

        await fixtureClient.orgMembershipProcess.update({ where: { id: reviewId }, data: { ...applicationTracks('PERSON_BG', 'ACTIVE'), bgClearedAt: new Date() } });
        await fixtureClient.person.update({ where: { id: f.otherId }, data: { lastBackgroundCheck: new Date() } });
        expect(await settleHouseholdBg(f.householdId)).toEqual(['cleared']);
        p = await row(id);
        expect(p.bgClearedAt).not.toBeNull();
    });

    it('stays blocked when the rejected adult leaves the household', async () => {
        const f = await family();
        await checkReview(f.otherId, 'BLOCKED');
        const id = await application(f.orgMembershipId, 'PENDING_PAYMENT');
        await settleHouseholdBg(f.householdId);
        const elsewhere = await prisma.household.create({ data: { name: `${TAG} elsewhere ${seq++}` } });
        await fixtureClient.person.update({ where: { id: f.otherId }, data: { householdId: elsewhere.id, isHouseholdLead: true } });
        expect(await settleHouseholdBg(f.householdId)).toEqual([]);
        expect((await row(id)).status).toBe('BLOCKED');
    });

    it('keeps a second rejection that arrives while blocked, even after that adult leaves', async () => {
        const f = await family();
        const first = await checkReview(f.leadId, 'BLOCKED');
        const id = await application(f.orgMembershipId, 'PENDING_PAYMENT');
        await settleHouseholdBg(f.householdId);
        await checkReview(f.otherId, 'BLOCKED');
        expect(await settleHouseholdBg(f.householdId)).toEqual([]);

        const elsewhere = await prisma.household.create({ data: { name: `${TAG} elsewhere ${seq++}` } });
        await fixtureClient.person.update({ where: { id: f.otherId }, data: { householdId: elsewhere.id, isHouseholdLead: true } });
        await sendBack(first, 'board reset');
        expect(await settleHouseholdBg(f.householdId)).toEqual([]);
        expect((await row(id)).status).toBe('BLOCKED');
    });

    it('leaves an application blocked by a household attestation alone', async () => {
        const f = await family();
        const id = await application(f.orgMembershipId, 'BLOCKED');
        expect(await settleHouseholdBg(f.householdId)).toEqual([]);
        expect((await row(id)).status).toBe('BLOCKED');
    });

    it('never moves a denied household\'s application, whatever its people\'s reviews do', async () => {
        const f = await family({ membership: 'DENIED' });
        const reviewId = await checkReview(f.otherId, 'PENDING_BG_REVIEW', 'board reset');
        const id = await application(f.orgMembershipId, 'BLOCKED');
        await prisma.auditLog.create({ data: { actorId: 0, action: 'EDIT', tableName: 'OrgMembershipProcess', affectedEntityId: id, oldData: { status: 'PENDING_PAYMENT' }, newData: { status: 'BLOCKED', reason: 'check review rejected', blockingReviewIds: [reviewId] } } });
        expect(await settleHouseholdBg(f.householdId)).toEqual(['denied']);
        expect((await row(id)).status).toBe('BLOCKED');

        const g = await family({ membership: 'DENIED' });
        const waiting = await application(g.orgMembershipId, 'PENDING_PAYMENT');
        expect(await settleHouseholdBg(g.householdId)).toEqual(['denied']);
        expect((await row(waiting)).bgClearedAt).toBeNull();
    });
});

describe('releaseDepartedRejection', () => {
    /** A household blocked by its other adult's rejection, who has since moved to another household; and a board actor from a third one. */
    async function departed() {
        const f = await family();
        const reviewId = await checkReview(f.otherId, 'BLOCKED');
        const id = await application(f.orgMembershipId, 'PENDING_PAYMENT');
        expect(await settleHouseholdBg(f.householdId)).toEqual(['blocked']);
        const elsewhere = await prisma.household.create({ data: { name: `${TAG} elsewhere ${seq++}` } });
        await fixtureClient.person.update({ where: { id: f.otherId }, data: { householdId: elsewhere.id, isHouseholdLead: true } });
        const board = await family();
        // A second lead, so the actor can leave their household.
        await fixtureClient.person.update({ where: { id: board.otherId }, data: { isHouseholdLead: true } });
        return { ...f, reviewId, id, elsewhereId: elsewhere.id, actorId: board.leadId };
    }

    it('returns the application to its resume step with an audit row, and leaves the rejection on the person', async () => {
        const d = await departed();
        expect(await releaseDepartedRejection(d.id, d.actorId, '  divorced, moved out  ')).toEqual({ status: 'PENDING_EXTERNAL_ACTION', steps: ['cleared'] });
        const p = await row(d.id);
        expect(p.status).toBe('PENDING_PAYMENT');
        expect(p.bgClearedAt).not.toBeNull();
        const audit = await prisma.auditLog.findFirstOrThrow({ where: { tableName: 'OrgMembershipProcess', affectedEntityId: d.id, actorId: d.actorId } });
        expect(audit.oldData).toMatchObject({ status: 'BLOCKED' });
        expect(audit.newData).toMatchObject({ status: 'PENDING_EXTERNAL_ACTION', action: "released from a departed person's rejection", reason: 'divorced, moved out', releasedReviewIds: [d.reviewId], departedPersonIds: [d.otherId] });
        expect((await row(d.reviewId)).status).toBe('BLOCKED');
    });

    it('stands when the settle after it fails, and leaves the application stuck for Retry', async () => {
        const f = await family();
        const reviewId = await checkReview(f.otherId, 'BLOCKED');
        const id = await application(f.orgMembershipId, 'PENDING_BG_CLEARANCE', { paidAt: new Date() });
        expect(await settleHouseholdBg(f.householdId)).toEqual(['blocked', 'paidReject']);
        const elsewhere = await prisma.household.create({ data: { name: `${TAG} elsewhere ${seq++}` } });
        await fixtureClient.person.update({ where: { id: f.otherId }, data: { householdId: elsewhere.id, isHouseholdLead: true } });
        const board = await family();
        jest.mocked(notifyBoardSettleStuck).mockClear();
        jest.mocked(recordUnreportedReversalOnProcess).mockRejectedValueOnce(new Error('Shopify unavailable'));

        expect(await releaseDepartedRejection(id, board.leadId, 'moved out')).toEqual({ status: 'PENDING_BG_CLEARANCE', steps: [] });
        const p = await row(id);
        expect(p).toMatchObject({ status: 'PENDING_BG_CLEARANCE', bgSettleError: 'Shopify unavailable' });
        expect(p.bgSettleFailedAt).not.toBeNull();
        expect(notifyBoardSettleStuck).toHaveBeenCalledTimes(1);
        const audit = await prisma.auditLog.findFirstOrThrow({ where: { tableName: 'OrgMembershipProcess', affectedEntityId: id, actorId: board.leadId } });
        expect(audit.newData).toMatchObject({ status: 'PENDING_BG_CLEARANCE', action: "released from a departed person's rejection", releasedReviewIds: [reviewId] });
    });

    it('returns an application blocked before review to the step it was blocked from', async () => {
        const f = await family();
        await checkReview(f.otherId, 'BLOCKED');
        const id = await application(f.orgMembershipId, 'INTAKE');
        await settleHouseholdBg(f.householdId);
        const elsewhere = await prisma.household.create({ data: { name: `${TAG} elsewhere ${seq++}` } });
        await fixtureClient.person.update({ where: { id: f.otherId }, data: { householdId: elsewhere.id, isHouseholdLead: true } });
        const board = await family();
        expect((await releaseDepartedRejection(id, board.leadId, 'moved out')).status).toBe('INTAKE');
    });

    it('is not undone by a later settle, and blocks again when the person rejoins', async () => {
        const d = await departed();
        await releaseDepartedRejection(d.id, d.actorId, 'moved out');
        await prisma.orgMembershipProcess.update({ where: { id: d.id }, data: { bgClearedAt: null } });
        expect(await settleHouseholdBg(d.householdId)).toEqual(['cleared']);
        expect((await row(d.id)).status).toBe('PENDING_PAYMENT');

        await fixtureClient.person.update({ where: { id: d.otherId }, data: { householdId: d.householdId, isHouseholdLead: false } });
        expect(await settleHouseholdBg(d.householdId)).toEqual(['blocked']);
        expect((await row(d.id)).status).toBe('BLOCKED');
    });

    it('still blocks the household the person is in now', async () => {
        const d = await departed();
        const newMembership = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: d.elsewhereId, status: 'NONE' } });
        const theirs = await application(newMembership.id, 'PENDING_PAYMENT');
        await releaseDepartedRejection(d.id, d.actorId, 'moved out');
        expect(await settleHouseholdBg(d.elsewhereId)).toEqual(['blocked']);
        expect((await row(theirs)).status).toBe('BLOCKED');
    });

    it('is refused while the rejected person is still in the household', async () => {
        const f = await family();
        await checkReview(f.otherId, 'BLOCKED');
        const id = await application(f.orgMembershipId, 'PENDING_PAYMENT');
        await settleHouseholdBg(f.householdId);
        const board = await family();
        await expect(releaseDepartedRejection(id, board.leadId, 'moved out')).rejects.toMatchObject({ code: 'wrong_phase' });
        expect((await row(id)).status).toBe('BLOCKED');
    });

    it('is refused while another adult still in the household is rejected', async () => {
        const d = await departed();
        await checkReview(d.leadId, 'BLOCKED');
        expect(await settleHouseholdBg(d.householdId)).toEqual([]);
        await expect(releaseDepartedRejection(d.id, d.actorId, 'moved out')).rejects.toMatchObject({ code: 'wrong_phase' });
        expect((await row(d.id)).status).toBe('BLOCKED');
    });

    it('is refused without a reason', async () => {
        const d = await departed();
        await expect(releaseDepartedRejection(d.id, d.actorId, '   ')).rejects.toMatchObject({ code: 'invalid_input' });
    });

    it("is refused for the actor's own household and for the departed person's current household, with a refusal row", async () => {
        const d = await departed();
        await expect(releaseDepartedRejection(d.id, d.leadId, 'moved out')).rejects.toMatchObject({ code: 'same_household_applicant' });
        const sameNewHousehold = await fixtureClient.person.create({ data: { name: 'New partner', email: `partner-${seq++}-${TAG}@example.com`, householdId: d.elsewhereId } });
        await expect(releaseDepartedRejection(d.id, sameNewHousehold.id, 'moved out')).rejects.toMatchObject({ code: 'same_household_applicant' });
        await expect(releaseDepartedRejection(d.id, d.otherId, 'moved out')).rejects.toMatchObject({ code: 'same_household_applicant' });
        expect(await prisma.auditLog.count({ where: { tableName: SELF_GRANT_REFUSAL_TABLE, actorId: { in: [d.leadId, sameNewHousehold.id, d.otherId] } } })).toBe(3);
        expect((await row(d.id)).status).toBe('BLOCKED');
    });

    it.each([
        ['the released household', (d: Awaited<ReturnType<typeof departed>>) => d.householdId],
        ["the departed person's current household", (d: Awaited<ReturnType<typeof departed>>) => d.elsewhereId],
    ])('is refused for an actor who joins %s while the release waits on its lock, with a refusal row', async (_label, joined) => {
        const d = await departed();
        await expect(moveWhileWaiting(joined(d), d.actorId, () => releaseDepartedRejection(d.id, d.actorId, 'moved out')))
            .rejects.toMatchObject({ code: 'same_household_applicant' });
        expect(await prisma.auditLog.count({ where: { tableName: SELF_GRANT_REFUSAL_TABLE, actorId: d.actorId } })).toBe(1);
        expect((await row(d.id)).status).toBe('BLOCKED');
    });

    it('is refused when the departed person moves on to a third household while the release waits on its lock', async () => {
        const d = await departed();
        const third = await prisma.household.create({ data: { name: `${TAG} third ${seq++}` } });
        await expect(moveWhileWaiting(d.householdId, d.otherId, () => releaseDepartedRejection(d.id, d.actorId, 'moved out'), third.id))
            .rejects.toMatchObject({ code: 'wrong_phase', message: expect.stringMatching(/moved household while you were working/) });
        expect((await row(d.id)).status).toBe('BLOCKED');
    });

    it('is refused for a denied household', async () => {
        const d = await departed();
        await fixtureClient.orgMembership.update({ where: { id: d.orgMembershipId }, data: { status: 'DENIED' } });
        await expect(releaseDepartedRejection(d.id, d.actorId, 'moved out')).rejects.toMatchObject({ code: 'wrong_phase' });
        expect((await row(d.id)).status).toBe('BLOCKED');
    });

    it('is refused for an application blocked by a household attestation, and one not blocked', async () => {
        const f = await family();
        const legacy = await application(f.orgMembershipId, 'BLOCKED');
        const board = await family();
        await expect(releaseDepartedRejection(legacy, board.leadId, 'moved out')).rejects.toMatchObject({ code: 'wrong_phase' });
        const g = await family();
        const open = await application(g.orgMembershipId, 'PENDING_PAYMENT');
        await expect(releaseDepartedRejection(open, board.leadId, 'moved out')).rejects.toMatchObject({ code: 'wrong_phase' });
    });
});

describe('a blocked application closed and reopened', () => {
    async function reopened(from: OrgMembershipProcessStatus = 'PENDING_PAYMENT') {
        const f = await family();
        const reviewId = await checkReview(f.otherId, 'BLOCKED');
        const id = await application(f.orgMembershipId, from);
        expect(await settleHouseholdBg(f.householdId)).toEqual(['blocked']);
        await closeAndReopen(id);
        return { ...f, reviewId, id };
    }

    it('stays blocked by the same rejection while the person is in the household', async () => {
        const r = await reopened();
        expect(await blockedByCheckReview(prisma, r.id)).toBe(true);
        expect(await settleHouseholdBg(r.householdId)).toEqual([]);
        expect((await row(r.id)).status).toBe('BLOCKED');
    });

    it('resumes to the step it was blocked from once the rejection is reset', async () => {
        const r = await reopened('INTAKE');
        await sendBack(r.reviewId, 'board reset');
        expect(await settleHouseholdBg(r.householdId)).toContain('resumed');
        expect((await row(r.id)).status).toBe('INTAKE');
    });

    it("needs the Board's release after the person leaves, which still bars their current household", async () => {
        const r = await reopened();
        const elsewhere = await prisma.household.create({ data: { name: `${TAG} elsewhere ${seq++}` } });
        await fixtureClient.person.update({ where: { id: r.otherId }, data: { householdId: elsewhere.id, isHouseholdLead: true } });
        expect(await settleHouseholdBg(r.householdId)).toEqual([]);
        const partner = await fixtureClient.person.create({ data: { name: 'New partner', email: `partner-${seq++}-${TAG}@example.com`, householdId: elsewhere.id } });
        await expect(releaseDepartedRejection(r.id, partner.id, 'moved out')).rejects.toMatchObject({ code: 'same_household_applicant' });
        const board = await family();
        expect((await releaseDepartedRejection(r.id, board.leadId, 'moved out')).status).toBe('PENDING_EXTERNAL_ACTION');
    });

    it('cannot be reset as a household application', async () => {
        const r = await reopened();
        const board = await family();
        await expect(boardResetReview(r.id, board.leadId, { reason: 'reset' })).rejects.toMatchObject({ code: 'wrong_phase' });
        expect((await row(r.id)).status).toBe('BLOCKED');
    });

    it('leaves one blocked by a household attestation as it was', async () => {
        const f = await family();
        const id = await application(f.orgMembershipId, 'BLOCKED');
        await prisma.auditLog.create({ data: { actorId: 0, action: 'EDIT', tableName: 'OrgMembershipProcess', affectedEntityId: id, oldData: { status: 'PENDING_BG_REVIEW' }, newData: { status: 'BLOCKED' } } });
        await closeAndReopen(id);
        expect(await blockedByCheckReview(prisma, id)).toBe(false);
        expect(await settleHouseholdBg(f.householdId)).toEqual([]);
    });
});

describe('a paid application its household never signed for', () => {
    async function paidUnsignedBlocked() {
        const f = await family({ leadCheck: null });
        const leadReviewId = await checkReview(f.leadId, 'PENDING_BG_REVIEW');
        const id = await application(f.orgMembershipId, 'BLOCKED', { paidAt: new Date() });
        await prisma.orgMembershipProcess.update({ where: { id }, data: { contractSignedAt: null } });
        await prisma.auditLog.create({ data: { actorId: 0, action: 'EDIT', tableName: 'OrgMembershipProcess', affectedEntityId: id, oldData: { status: 'PENDING_EXTERNAL_ACTION' }, newData: { status: 'BLOCKED' } } });
        return { ...f, id, leadReviewId };
    }

    it('resets to the agreement step, and activates only once signed and cleared', async () => {
        const f = await paidUnsignedBlocked();
        const board = await family();
        expect(await boardResetReview(f.id, board.leadId, { reason: 'reset' })).toEqual({ status: 'PENDING_EXTERNAL_ACTION' });
        expect((await row(f.id)).status).toBe('PENDING_EXTERNAL_ACTION');

        await markContractSigned(f.id);
        expect((await row(f.id)).status).toBe('PENDING_BG_CLEARANCE');

        await fixtureClient.orgMembershipProcess.update({ where: { id: f.leadReviewId }, data: { ...applicationTracks('PERSON_BG', 'ACTIVE'), bgClearedAt: FRESH } });
        await fixtureClient.person.update({ where: { id: f.leadId }, data: { lastBackgroundCheck: FRESH } });
        expect(await settleHouseholdBg(f.householdId)).toEqual(['cleared']);
        expect((await row(f.id)).status).toBe('ACTIVE');
        expect((await prisma.orgMembership.findUniqueOrThrow({ where: { id: f.orgMembershipId } })).status).toBe('ACTIVE');
    });

    it('at PENDING_BG_CLEARANCE moves to the agreement step when cleared, and activates once signed', async () => {
        const f = await family();
        const id = await application(f.orgMembershipId, 'PENDING_BG_CLEARANCE', { paidAt: new Date() });
        await prisma.orgMembershipProcess.update({ where: { id }, data: { contractSignedAt: null } });
        expect(await settleHouseholdBg(f.householdId)).toEqual(['cleared']);
        const waiting = await row(id);
        expect(waiting.status).toBe('PENDING_EXTERNAL_ACTION');
        expect(waiting.bgClearedAt).not.toBeNull();
        expect((await prisma.orgMembership.findUniqueOrThrow({ where: { id: f.orgMembershipId } })).status).toBe('NONE');
        const audit = await prisma.auditLog.findFirstOrThrow({ where: { tableName: 'OrgMembershipProcess', affectedEntityId: id }, orderBy: { id: 'desc' } });
        expect(audit.oldData).toMatchObject({ status: 'PENDING_BG_CLEARANCE' });
        expect(audit.newData).toMatchObject({ status: 'PENDING_EXTERNAL_ACTION', bgCleared: true });

        await markContractSigned(id);
        expect((await row(id)).status).toBe('ACTIVE');
        expect((await prisma.orgMembership.findUniqueOrThrow({ where: { id: f.orgMembershipId } })).status).toBe('ACTIVE');
    });
});

describe("a won't-renew note when a paid application activates", () => {
    const BOUNDARY = new Date('2000-09-01T00:00:00Z');
    const noteOf = async (orgMembershipId: number) => (await prisma.orgMembership.findUniqueOrThrow({ where: { id: orgMembershipId } })).notRenewingYear;
    const membershipAudit = (orgMembershipId: number) => prisma.auditLog.findMany({ where: { tableName: 'OrgMembership', affectedEntityId: orgMembershipId }, orderBy: { id: 'asc' } });
    const noteRows = async (orgMembershipId: number) =>
        (await membershipAudit(orgMembershipId)).filter((r) => typeof r.newData === 'object' && r.newData !== null && 'notRenewingYear' in r.newData);

    it('a revoked household that rejoins clears its note on activation and is back in renewal outreach', async () => {
        const f = await family({ membership: 'REVOKED' });
        const year = notRenewingTargetYear(BOUNDARY, new Date());
        await prisma.orgMembership.update({ where: { id: f.orgMembershipId }, data: { notRenewingYear: year } });
        const id = await application(f.orgMembershipId, 'PENDING_BG_CLEARANCE', { paidAt: new Date() });

        expect(await settleHouseholdBg(f.householdId)).toEqual(['cleared']);

        expect((await row(id)).status).toBe('ACTIVE');
        expect(await noteOf(f.orgMembershipId)).toBeNull();
        const [cleared] = await noteRows(f.orgMembershipId);
        expect(cleared.newData).toEqual({ notRenewingYear: null, reason: `joining application #${id} activated` });
        expect(cleared.actorSystem).toBe('system:membership-bg-settle');
        const { items } = await computeRecipientSnapshot('opening');
        expect(items.map((i) => i.personId)).toContain(f.leadId);
    });

    it('a household with no note activates with no note audit row', async () => {
        const f = await family({ membership: 'REVOKED' });
        await application(f.orgMembershipId, 'PENDING_BG_CLEARANCE', { paidAt: new Date() });

        expect(await settleHouseholdBg(f.householdId)).toEqual(['cleared']);

        expect(await noteOf(f.orgMembershipId)).toBeNull();
        expect(await noteRows(f.orgMembershipId)).toEqual([]);
    });

    it("a renewal's activation leaves the note as it is", async () => {
        const f = await family({ membership: 'ACTIVE' });
        const year = notRenewingTargetYear(BOUNDARY, new Date());
        await prisma.orgMembership.update({ where: { id: f.orgMembershipId }, data: { notRenewingYear: year } });
        const id = await application(f.orgMembershipId, 'PENDING_BG_CLEARANCE', { paidAt: new Date(), kind: 'RENEWAL' });

        expect(await settleHouseholdBg(f.householdId)).toEqual(['cleared']);

        expect((await row(id)).status).toBe('ACTIVE');
        expect(await noteOf(f.orgMembershipId)).toBe(year);
        expect(await noteRows(f.orgMembershipId)).toEqual([]);
    });
});
