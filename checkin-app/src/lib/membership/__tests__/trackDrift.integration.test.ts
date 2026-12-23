/**
 * @jest-environment node
 */
/**
 * The application-track drift report over a real database: each class seeded as a row,
 * the report run, and the class found once on that row. Nothing is written by the report.
 */
import type { Prisma } from '@/generated/prisma/client';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { snapshotBoardSettings } from '@/test-helpers/boardSettings';
import { deleteMembershipsWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';
import { scanTrackDrift } from '@/lib/membership/trackDrift';
import { DRIFT_LIBRARY, driftProblemItems, runLifecycleReconcile } from '@/lib/lifecycleDrift';
import type { TrackDriftClass } from '@/lib/lifecycleDriftClasses';
import { TEST_MEMBERSHIP_YEAR } from '@/test-helpers/membershipYear';
import { withoutGuards } from '@/test-helpers/withoutGuards';

const TAG = 'track-drift-test';
const T = new Date('2026-11-01T12:00:00Z');

let seq = 0;
let restoreBoardSettings: () => Promise<void> = async () => {};
const householdIds: number[] = [];
const orders: string[] = [];

type Family = { householdId: number; orgMembershipId: number; leadId: number; adultId: number };

/** A household with a lead, another adult and a membership row. */
async function family(status: 'NONE' | 'DENIED' = 'NONE'): Promise<Family> {
    const n = seq++;
    const household = await prisma.household.create({ data: { name: `Family ${n} ${TAG}` } });
    householdIds.push(household.id);
    const lead = await fixtureClient.person.create({
        data: { email: `lead-${n}-${TAG}@example.com`, name: 'Lead Parent', isDeclaredAdult: true, householdId: household.id },
    });
    await prisma.person.update({ where: { id: lead.id }, data: { isHouseholdLead: true } });
    const adult = await fixtureClient.person.create({
        data: { email: `adult-${n}-${TAG}@example.com`, name: 'Other Adult', isDeclaredAdult: true, householdId: household.id },
    });
    const membership = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: household.id, status } });
    return { householdId: household.id, orgMembershipId: membership.id, leadId: lead.id, adultId: adult.id };
}

/** A joining application signed-for and submitted, waiting at the agreement step, every track in step. */
const waiting = (f: Family): Prisma.OrgMembershipProcessUncheckedCreateInput => ({
    kind: 'INITIAL',
    status: 'PENDING_EXTERNAL_ACTION',
    orgMembershipId: f.orgMembershipId,
    membershipYear: TEST_MEMBERSHIP_YEAR,
    submittedAt: T,
    checkGate: 'NOT_STARTED',
});

/** A signed, paid application held for its check. */
const held = (f: Family): Prisma.OrgMembershipProcessUncheckedCreateInput => ({
    ...waiting(f),
    status: 'PENDING_BG_CLEARANCE',
    contractSignedAt: T,
    paidAt: T,
});

async function seed(data: Prisma.OrgMembershipProcessUncheckedCreateInput): Promise<number> {
    const row = await fixtureClient.orgMembershipProcess.create({ data });
    return row.id;
}

async function order(): Promise<string> {
    const id = `order-${seq++}-${TAG}`;
    orders.push(id);
    return id;
}

/** The classes the report finds on one row. */
async function classesOf(processId: number): Promise<TrackDriftClass[]> {
    const { findings } = await scanTrackDrift(prisma);
    return findings.filter((f) => f.processId === processId).map((f) => f.cls);
}

beforeAll(async () => {
    restoreBoardSettings = await snapshotBoardSettings();
    const data = { bgRecheckMonths: 12, orgMembershipYearBoundary: new Date(Date.now() + 30 * 86400_000) };
    await prisma.boardSettings.upsert({ where: { id: 1 }, create: { id: 1, ...data }, update: data });
});

afterEach(async () => {
    await fixtureClient.paymentException.deleteMany({ where: { shopifyOrderId: { in: orders } } });
    await fixtureClient.orderReversal.deleteMany({ where: { shopifyOrderId: { in: orders } } });
    await deleteProcessesWithDependents(fixtureClient, {
        where: { OR: [{ subjectPerson: { householdId: { in: householdIds } } }, { requestedForHouseholdId: { in: householdIds } }] },
    });
    await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: householdIds } });
    await prisma.auditLog.deleteMany({ where: { actorSystem: `system:${TAG}` } });
    await prisma.lifecycleDriftReport.deleteMany({});
    await prisma.problemDismissal.deleteMany({ where: { library: DRIFT_LIBRARY } });
    await fixtureClient.person.deleteMany({ where: { householdId: { in: householdIds } } });
    await prisma.household.deleteMany({ where: { id: { in: householdIds } } });
    householdIds.length = 0;
    orders.length = 0;
});

afterAll(async () => {
    await restoreBoardSettings();
});

describe('application-track drift report', () => {
    it('finds nothing on an application whose tracks are in step', async () => {
        const id = await seed(waiting(await family()));
        expect(await classesOf(id)).toEqual([]);
    });

    it('track-submitted-at: a submitted step with no submitted time', async () => {
        const id = await seed({ ...waiting(await family()), submittedAt: null });
        expect(await classesOf(id)).toEqual(['track-submitted-at']);
    });

    it('track-refund-owed-at: a denied household\'s paid application with no refund owed', async () => {
        const id = await seed(held(await family('DENIED')));
        expect(await classesOf(id)).toEqual(['track-refund-owed-at']);
    });

    it('track-check-gate: a stored gate the people\'s checks no longer give', async () => {
        const id = await seed({ ...waiting(await family()), checkGate: 'UNDERWAY' });
        expect(await classesOf(id)).toEqual(['track-check-gate']);
    });

    it('track-blocked-at: a blocked time on an application that is not blocked', async () => {
        const id = await seed({ ...waiting(await family()), blockedAt: T });
        expect(await classesOf(id)).toEqual(['track-blocked-at']);
    });

    it('track-archived-at: a closed application with no closed time', async () => {
        const id = await seed({ ...waiting(await family()), status: 'ARCHIVED', archivedFromStatus: 'PENDING_EXTERNAL_ACTION', archivedReason: 'BOARD' });
        expect(await classesOf(id)).toEqual(['track-archived-at']);
    });

    it('track-archived-reason: a closed application with no close reason', async () => {
        const id = await seed({ ...waiting(await family()), status: 'ARCHIVED', archivedFromStatus: 'PENDING_EXTERNAL_ACTION', archivedAt: T });
        expect(await classesOf(id)).toEqual(['track-archived-reason']);
    });

    it('track-activated-at: an active application with no activation time', async () => {
        const id = await seed({ ...held(await family()), status: 'ACTIVE', checkGate: 'CLEARED' });
        expect(await classesOf(id)).toEqual(['track-activated-at']);
    });

    it('track-payment-reversed-at: paid on an order in the reversal ledger, not marked reversed', async () => {
        const shopifyOrderId = await order();
        await fixtureClient.orderReversal.create({ data: { shopifyOrderId, kind: 'REFUND' } });
        const id = await seed({ ...held(await family()), shopifyOrderId });
        expect(await classesOf(id)).toEqual(['track-payment-reversed-at']);
    });

    it('status-disagrees: a check review stored waiting while its stamp says cleared', async () => {
        const f = await family();
        const id = await seed({ kind: 'PERSON_BG', status: 'PENDING_BG_REVIEW', subjectPersonId: f.adultId, bgClearedAt: T });
        expect(await classesOf(id)).toEqual(['status-disagrees']);
    });

    it('legacy-status: a renewal at a step the app no longer uses', async () => {
        const id = await seed({ ...waiting(await family()), kind: 'RENEWAL', status: 'RENEWAL_PENDING_BG' });
        expect(await classesOf(id)).toEqual(['legacy-status']);
    });

    it('agreement-signed-without-time: an agreement marked signed with no signing time', async () => {
        const f = await family();
        const id = await seed({ kind: 'PERSON_AGREEMENT', status: 'ACTIVE', subjectPersonId: f.adultId, membershipYear: TEST_MEMBERSHIP_YEAR });
        expect(await classesOf(id)).toEqual(['agreement-signed-without-time']);
    });

    it('reversal-not-in-ledger: paid on an order with an open reversal problem and no ledger row', async () => {
        const shopifyOrderId = await order();
        const f = await family();
        const id = await seed({ ...held(f), shopifyOrderId });
        await fixtureClient.paymentException.create({ data: { kind: 'CHARGEBACK', status: 'OPEN', shopifyOrderId, processId: id } });
        expect(await classesOf(id)).toEqual(['reversal-not-in-ledger']);
    });

    it('owner-rule: a household application that also names a person', async () => {
        const f = await family();
        await withoutGuards(fixtureClient, ['process_household_owner'], async (tx) => {
            const { id } = await tx.orgMembershipProcess.create({ data: { ...waiting(f), subjectPersonId: f.leadId } });
            const { findings } = await scanTrackDrift(tx);
            expect(findings.filter((finding) => finding.processId === id).map((finding) => finding.cls)).toEqual(['owner-rule']);
        });
    });

    it('accepted-blocked-before-submit: unsubmitted, the household holding a rejected review', async () => {
        const f = await family();
        await seed({ kind: 'PERSON_BG', status: 'BLOCKED', subjectPersonId: f.adultId, blockedAt: T });
        const id = await seed({ kind: 'INITIAL', status: 'INTAKE', orgMembershipId: f.orgMembershipId, membershipYear: TEST_MEMBERSHIP_YEAR, checkGate: 'BLOCKED' });
        expect(await classesOf(id)).toEqual(['accepted-blocked-before-submit']);
    });

    describe('a submitted application that is blocked', () => {
        const move = (affectedEntityId: number, from: string, newData: Prisma.InputJsonObject) =>
            prisma.auditLog.create({ data: { actorId: 0, actorSystem: `system:${TAG}`, action: 'EDIT', tableName: 'OrgMembershipProcess', affectedEntityId, oldData: { status: from }, newData, timestamp: T } });

        it('is in step with no blocked time of its own when a rejected check review blocked it', async () => {
            const f = await family();
            const review = await seed({ kind: 'PERSON_BG', status: 'BLOCKED', subjectPersonId: f.adultId, blockedAt: T });
            const id = await seed({ ...waiting(f), status: 'BLOCKED', checkGate: 'BLOCKED' });
            await move(id, 'INTAKE', { status: 'PENDING_EXTERNAL_ACTION' });
            await move(id, 'PENDING_EXTERNAL_ACTION', { status: 'BLOCKED', reason: 'check review rejected', blockingReviewIds: [review] });
            expect(await classesOf(id)).toEqual([]);
        });

        it('track-blocked-at: needs one when anything else blocked it', async () => {
            const id = await seed({ ...waiting(await family()), status: 'BLOCKED' });
            await move(id, 'INTAKE', { status: 'PENDING_EXTERNAL_ACTION' });
            await move(id, 'PENDING_EXTERNAL_ACTION', { status: 'BLOCKED' });
            expect(await classesOf(id)).toEqual(['track-blocked-at']);
        });
    });

    it('accepted-check-fell-back: waiting for payment while no check is started', async () => {
        const id = await seed({ ...waiting(await family()), status: 'PENDING_PAYMENT', contractSignedAt: T });
        expect(await classesOf(id)).toEqual(['accepted-check-fell-back']);
    });

    it('known-manual-payment-on-reversed-order: a Board grant marked reversed by the earlier order in its slot', async () => {
        const shopifyOrderId = await order();
        await fixtureClient.orderReversal.create({ data: { shopifyOrderId, kind: 'REFUND' } });
        const id = await seed({ ...held(await family()), shopifyOrderId, paymentReversedAt: T });
        await fixtureClient.membershipPayment.create({ data: { processId: id, kind: 'BOARD_GRANT', membershipYear: TEST_MEMBERSHIP_YEAR, recordedAt: T, paying: true } });
        expect(await classesOf(id)).toEqual(['known-manual-payment-on-reversed-order']);
    });

    it('info-activated-then-closed: closed from active, its activation time kept', async () => {
        const id = await seed({ ...held(await family()), status: 'ARCHIVED', archivedFromStatus: 'ACTIVE', archivedAt: T, archivedReason: 'BOARD', activatedAt: T, checkGate: 'CLEARED' });
        expect(await classesOf(id)).toEqual(['info-activated-then-closed']);
    });

    it('info-settle-in-flight: a stuck settle is left for the next run', async () => {
        const id = await seed({ ...waiting(await family()), submittedAt: null, bgSettleFailedAt: new Date() });
        expect(await classesOf(id)).toEqual(['info-settle-in-flight']);
    });

    it('info-settle-in-flight: a check review changed in the household in the last few minutes', async () => {
        const f = await family();
        const review = await seed({ kind: 'PERSON_BG', status: 'PENDING_BG_REVIEW', subjectPersonId: f.adultId });
        await prisma.auditLog.create({ data: { actorId: 0, actorSystem: `system:${TAG}`, action: 'EDIT', tableName: 'OrgMembershipProcess', affectedEntityId: review } });
        const id = await seed({ ...waiting(f), checkGate: 'UNDERWAY' });
        expect(await classesOf(id)).toEqual(['info-settle-in-flight']);
    });

    it('writes nothing to the rows it reads', async () => {
        const id = await seed({ ...waiting(await family()), submittedAt: null, checkGate: 'UNDERWAY' });
        const before = await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id } });
        await scanTrackDrift(prisma);
        expect(await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id } })).toEqual(before);
    });
});

describe('the reconciler with track findings', () => {
    it('records the gate findings on Problems with what to do, and leaves accepted ones off', async () => {
        const legacy = await seed({ ...waiting(await family()), kind: 'RENEWAL', status: 'RENEWAL_PENDING_BG' });
        const accepted = await seed({ ...waiting(await family()), status: 'PENDING_PAYMENT', contractSignedAt: T });

        const summary = await runLifecycleReconcile();

        const recorded = await prisma.lifecycleDriftReport.findMany({
            where: { key: { in: [`process ${legacy}`, `process ${accepted}`] }, invariant: { in: ['legacy-status', 'accepted-check-fell-back'] } },
        });
        expect(recorded.map((r) => `${r.key}: ${r.invariant}`)).toEqual([`process ${legacy}: legacy-status`]);
        expect(summary.gateItems).toBeGreaterThanOrEqual(1);
        expect(summary.listed).toBeGreaterThanOrEqual(1);
        const [item] = (await driftProblemItems()).filter((i) => i.id === `process ${legacy}`);
        expect(item.detail).toContain('Open the application and move it to a current step, or close it.');
    });
});
