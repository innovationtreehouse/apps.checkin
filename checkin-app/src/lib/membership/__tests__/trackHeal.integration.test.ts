/**
 * @jest-environment node
 */
/**
 * The track heal over a real database: each healed class seeded as a row, the sweep run,
 * and the row found healed and audited. A second sweep writes nothing.
 */
import type { Prisma } from '@/generated/prisma/client';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { snapshotBoardSettings } from '@/test-helpers/boardSettings';
import { deleteMembershipsWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';
import { scanTrackDrift } from '@/lib/membership/trackDrift';
import { logger } from '@/lib/logger';
import { DRIFT_LIBRARY, runLifecycleReconcile } from '@/lib/lifecycleDrift';
import { TRACK_DRIFT_CLASSES, type TrackDriftClass } from '@/lib/lifecycleDriftClasses';
import { TEST_MEMBERSHIP_YEAR } from '@/test-helpers/membershipYear';

/** A household whose gate refresh throws, set by the failed-heal test. */
let mockFailingHousehold: number | null = null;

jest.mock('@/lib/membership/checkGate', () => {
    const actual = jest.requireActual<typeof import('@/lib/membership/checkGate')>('@/lib/membership/checkGate');
    return {
        ...actual,
        refreshCheckGates: async (...args: Parameters<typeof actual.refreshCheckGates>) => {
            if (mockFailingHousehold !== null && args[1].includes(mockFailingHousehold)) throw new Error('gate refresh failed');
            return actual.refreshCheckGates(...args);
        },
    };
});

// The sweep's signing and payment heals have suites of their own; here they write nothing.
jest.mock('@/lib/membership/signingHeal', () => ({ healSigningDrift: async () => ({ healed: {}, failed: [] }) }));
jest.mock('@/lib/membership/paymentHeal', () => ({ healPaymentDrift: async () => ({ healed: {}, refundRows: 0, failed: [] }) }));

const TAG = 'track-heal-test';
const HEAL_ACTOR = 'cron:lifecycle-reconcile';
const T = new Date('2026-11-01T12:00:00Z');
const T2 = new Date('2026-11-05T12:00:00Z');

let seq = 0;
let restoreBoardSettings: () => Promise<void> = async () => {};
const householdIds: number[] = [];
const orders: string[] = [];
const processIds: number[] = [];

type Family = { householdId: number; orgMembershipId: number; leadId: number; adultId: number };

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

/** A joining application submitted and waiting at the agreement step, every track in step. */
const waiting = (f: Family): Prisma.OrgMembershipProcessUncheckedCreateInput => ({
    kind: 'INITIAL',
    status: 'PENDING_EXTERNAL_ACTION',
    orgMembershipId: f.orgMembershipId,
    membershipYear: TEST_MEMBERSHIP_YEAR,
    submittedAt: T,
    checkGate: 'NOT_STARTED',
    stageEnteredAt: T,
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
    processIds.push(row.id);
    return row.id;
}

function order(): string {
    const id = `order-${seq++}-${TAG}`;
    orders.push(id);
    return id;
}

/** A past audit row on an application, as a command wrote it. */
const audit = (affectedEntityId: number, oldData: Prisma.InputJsonValue, newData: Prisma.InputJsonValue, timestamp: Date, tableName = 'OrgMembershipProcess') =>
    prisma.auditLog.create({ data: { actorId: 0, actorSystem: `system:${TAG}`, action: 'EDIT', tableName, affectedEntityId, oldData, newData, timestamp } });

const row = (id: number) => prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id } });

const healAudits = (id: number) =>
    prisma.auditLog.findMany({ where: { tableName: 'OrgMembershipProcess', affectedEntityId: id, actorSystem: HEAL_ACTOR }, orderBy: { id: 'asc' } });

async function classesOf(id: number): Promise<TrackDriftClass[]> {
    const { findings } = await scanTrackDrift(prisma);
    return findings.filter((f) => f.processId === id).map((f) => f.cls);
}

/**
 * Runs the sweep and checks the row's heal was audited once with `cls`; runs it again and
 * checks nothing more was written to the row. Returns the healed row.
 */
async function healOnce(id: number, cls: TrackDriftClass) {
    const summary = await runLifecycleReconcile();
    expect(summary.trackHealed[cls]).toBeGreaterThanOrEqual(1);
    const audits = await healAudits(id);
    expect(audits).toHaveLength(1);
    // A missing ledger row is recorded through recordReversal, whose audit row names the order instead.
    if (cls !== 'reversal-not-in-ledger') expect(audits[0].newData).toEqual(expect.objectContaining({ healed: [cls] }));
    expect(await classesOf(id)).toEqual([]);

    const healed = await row(id);
    await runLifecycleReconcile();
    expect(await healAudits(id)).toHaveLength(1);
    expect(await row(id)).toEqual(healed);
    return healed;
}

beforeAll(async () => {
    restoreBoardSettings = await snapshotBoardSettings();
    const data = { bgRecheckMonths: 12, orgMembershipYearBoundary: new Date(Date.now() + 30 * 86400_000) };
    await prisma.boardSettings.upsert({ where: { id: 1 }, create: { id: 1, ...data }, update: data });
});

afterEach(async () => {
    jest.restoreAllMocks();
    mockFailingHousehold = null;
    await prisma.auditLog.deleteMany({ where: { OR: [{ actorSystem: `system:${TAG}` }, { actorSystem: HEAL_ACTOR, tableName: 'OrgMembershipProcess', affectedEntityId: { in: processIds } }] } });
    await fixtureClient.paymentException.deleteMany({ where: { shopifyOrderId: { in: orders } } });
    await fixtureClient.orderReversal.deleteMany({ where: { shopifyOrderId: { in: orders } } });
    await deleteProcessesWithDependents(fixtureClient, {
        where: { OR: [{ subjectPerson: { householdId: { in: householdIds } } }, { requestedForHouseholdId: { in: householdIds } }] },
    });
    await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: householdIds } });
    await prisma.lifecycleDriftReport.deleteMany({});
    await prisma.problemDismissal.deleteMany({ where: { library: DRIFT_LIBRARY } });
    await fixtureClient.person.deleteMany({ where: { householdId: { in: householdIds } } });
    await prisma.household.deleteMany({ where: { id: { in: householdIds } } });
    householdIds.length = 0;
    orders.length = 0;
    processIds.length = 0;
});

afterAll(async () => {
    await restoreBoardSettings();
});

describe('the track heal', () => {
    it('track-submitted-at: fills the time the application left intake', async () => {
        const id = await seed({ ...waiting(await family()), submittedAt: null });
        await audit(id, { status: 'INTAKE' }, { status: 'PENDING_EXTERNAL_ACTION' }, T2);
        expect((await healOnce(id, 'track-submitted-at')).submittedAt).toEqual(T2);
    });

    it('track-submitted-at: fills the creation time when no audit row records the submit', async () => {
        const id = await seed({ ...waiting(await family()), submittedAt: null });
        const { createdAt } = await row(id);
        expect((await healOnce(id, 'track-submitted-at')).submittedAt).toEqual(createdAt);
    });

    it('track-refund-owed-at: fills the denial time on a denied household\'s paid application', async () => {
        const f = await family('DENIED');
        await audit(f.orgMembershipId, { status: 'NONE' }, { status: 'DENIED' }, T2, 'OrgMembership');
        const id = await seed(held(f));
        expect((await healOnce(id, 'track-refund-owed-at')).refundOwedAt).toEqual(T2);
    });

    it('track-check-gate: refreshes the gate through its writer', async () => {
        const id = await seed({ ...waiting(await family()), checkGate: 'UNDERWAY' });
        const healed = await healOnce(id, 'track-check-gate');
        expect(healed.checkGate).toBe('NOT_STARTED');
        const [entry] = await healAudits(id);
        expect(entry.oldData).toEqual({ checkGate: 'UNDERWAY' });
        expect(entry.newData).toEqual({ checkGate: 'NOT_STARTED', healed: ['track-check-gate'] });
    });

    it('track-blocked-at: clears a blocked time on an application that is not blocked', async () => {
        const id = await seed({ ...waiting(await family()), blockedAt: T });
        expect((await healOnce(id, 'track-blocked-at')).blockedAt).toBeNull();
    });

    it('track-blocked-at: fills a blocked check review\'s time from its step', async () => {
        const f = await family();
        const id = await seed({ kind: 'PERSON_BG', status: 'BLOCKED', subjectPersonId: f.adultId, stageEnteredAt: T2 });
        expect((await healOnce(id, 'track-blocked-at')).blockedAt).toEqual(T2);
    });

    it('track-archived-at: fills a closed application\'s time from its step', async () => {
        const id = await seed({ ...waiting(await family()), status: 'ARCHIVED', archivedFromStatus: 'PENDING_EXTERNAL_ACTION', archivedReason: 'BOARD', stageEnteredAt: T2 });
        expect((await healOnce(id, 'track-archived-at')).archivedAt).toEqual(T2);
    });

    it('track-archived-reason: fills the reason its close recorded', async () => {
        const id = await seed({ ...waiting(await family()), status: 'ARCHIVED', archivedFromStatus: 'PENDING_EXTERNAL_ACTION', archivedAt: T });
        await audit(id, { status: 'PENDING_EXTERNAL_ACTION' }, { status: 'ARCHIVED', reason: 'household denied' }, T);
        expect((await healOnce(id, 'track-archived-reason')).archivedReason).toBe('DENIAL');
    });

    it('track-archived-reason: reads any other close of an application as the Board\'s', async () => {
        const id = await seed({ ...waiting(await family()), status: 'ARCHIVED', archivedFromStatus: 'PENDING_EXTERNAL_ACTION', archivedAt: T });
        await audit(id, { status: 'PENDING_EXTERNAL_ACTION' }, { status: 'ARCHIVED' }, T);
        expect((await healOnce(id, 'track-archived-reason')).archivedReason).toBe('BOARD');
    });

    it.each([
        ['opened for the wrong person', { action: 'closed: opened for the wrong person' }, 'WRONG_PERSON'],
        ['a duplicate a person merge closed', { reason: 'duplicate PERSON_BG resolved by participant merge' }, 'MERGE'],
        ['closed with no reason recorded', {}, 'REVIEW_CLOSED'],
    ])('track-archived-reason: a check review %s', async (_label, close, reason) => {
        const f = await family();
        const id = await seed({ kind: 'PERSON_BG', status: 'ARCHIVED', archivedFromStatus: 'PENDING_BG_REVIEW', archivedAt: T, stageEnteredAt: T, subjectPersonId: f.adultId });
        await audit(id, { status: 'PENDING_BG_REVIEW' }, { status: 'ARCHIVED', ...close }, T);
        expect((await healOnce(id, 'track-archived-reason')).archivedReason).toBe(reason);
    });

    it('track-activated-at: fills an active application\'s activation time', async () => {
        const id = await seed({ ...held(await family()), status: 'ACTIVE', checkGate: 'CLEARED' });
        await audit(id, { status: 'PENDING_BG_CLEARANCE' }, { status: 'ACTIVE' }, T2);
        expect((await healOnce(id, 'track-activated-at')).activatedAt).toEqual(T2);
    });

    it('track-payment-reversed-at: marks an application paid on an order in the ledger', async () => {
        const shopifyOrderId = order();
        await fixtureClient.orderReversal.create({ data: { shopifyOrderId, kind: 'REFUND', recordedAt: T2 } });
        const id = await seed({ ...held(await family()), shopifyOrderId });
        expect((await healOnce(id, 'track-payment-reversed-at')).paymentReversedAt).toEqual(T2);
    });

    it('track-payment-reversed-at: clears the mark when the order has no ledger row', async () => {
        const id = await seed({ ...held(await family()), shopifyOrderId: order(), paymentReversedAt: T });
        expect((await healOnce(id, 'track-payment-reversed-at')).paymentReversedAt).toBeNull();
    });

    it('reversal-not-in-ledger: records the ledger row, which marks the application', async () => {
        const shopifyOrderId = order();
        const id = await seed({ ...held(await family()), shopifyOrderId });
        await fixtureClient.paymentException.create({ data: { kind: 'CHARGEBACK', status: 'OPEN', shopifyOrderId, processId: id } });

        const healed = await healOnce(id, 'reversal-not-in-ledger');

        const ledger = await prisma.orderReversal.findUniqueOrThrow({ where: { shopifyOrderId } });
        expect(ledger.kind).toBe('CHARGEBACK');
        expect(healed.paymentReversedAt).toEqual(ledger.recordedAt);
        const [entry] = await healAudits(id);
        expect(entry.newData).toEqual(expect.objectContaining({ reversedOrder: shopifyOrderId, reversalKind: 'CHARGEBACK' }));
    });
});

describe('what the track heal leaves alone', () => {
    it('fills an accepted row\'s missing column and leaves its gate, step and other columns', async () => {
        const f = await family();
        await seed({ kind: 'PERSON_BG', status: 'BLOCKED', subjectPersonId: f.adultId, blockedAt: T });
        const shopifyOrderId = order();
        await fixtureClient.orderReversal.create({ data: { shopifyOrderId, kind: 'REFUND', recordedAt: T2 } });
        const id = await seed({
            kind: 'INITIAL', status: 'INTAKE', orgMembershipId: f.orgMembershipId, membershipYear: TEST_MEMBERSHIP_YEAR,
            checkGate: 'BLOCKED', paidAt: T, shopifyOrderId, archivedReason: 'BOARD',
        });
        expect(await classesOf(id)).toEqual(['track-archived-reason', 'track-payment-reversed-at', 'accepted-blocked-before-submit']);
        const before = await row(id);

        await runLifecycleReconcile();

        expect(await row(id)).toEqual({ ...before, paymentReversedAt: T2 });
        expect((await healAudits(id)).map((a) => a.newData)).toEqual([{ paymentReversedAt: T2.toISOString(), healed: ['track-payment-reversed-at'] }]);
        expect(await classesOf(id)).toEqual(['track-archived-reason', 'accepted-blocked-before-submit']);
    });

    it('writes nothing to an accepted row with no other finding', async () => {
        const id = await seed({ ...waiting(await family()), status: 'PENDING_PAYMENT', contractSignedAt: T });
        expect(await classesOf(id)).toEqual(['accepted-check-fell-back']);
        const before = await row(id);

        await runLifecycleReconcile();

        expect(await row(id)).toEqual(before);
        expect(await healAudits(id)).toEqual([]);
    });

    it('skips a row in flight', async () => {
        const id = await seed({ ...waiting(await family()), submittedAt: null, bgSettleFailedAt: new Date() });
        const before = await row(id);

        await runLifecycleReconcile();

        expect(await row(id)).toEqual(before);
        expect(await healAudits(id)).toEqual([]);
    });

    it('leaves the Board\'s classes alone', async () => {
        const f = await family();
        const legacy = await seed({ ...waiting(f), kind: 'RENEWAL', status: 'RENEWAL_PENDING_BG' });
        const unsigned = await seed({ kind: 'PERSON_AGREEMENT', status: 'ACTIVE', subjectPersonId: f.adultId, membershipYear: TEST_MEMBERSHIP_YEAR });
        const before = [await row(legacy), await row(unsigned)];

        await runLifecycleReconcile();

        expect([await row(legacy), await row(unsigned)]).toEqual(before);
        expect([...(await healAudits(legacy)), ...(await healAudits(unsigned))]).toEqual([]);
    });

    it('a heal that throws is logged and listed as a failed heal, and the other households are still healed', async () => {
        const broken = await family();
        const failing = await seed({ ...waiting(broken), checkGate: 'UNDERWAY' });
        const healing = await seed({ ...waiting(await family()), submittedAt: null });
        mockFailingHousehold = broken.householdId;
        const logged = jest.spyOn(logger, 'error').mockImplementation(() => {});

        const summary = await runLifecycleReconcile();

        expect(summary.failed).toBeGreaterThanOrEqual(1);
        expect(logged).toHaveBeenCalledWith(expect.stringContaining(`${failing}`), expect.any(Error));
        expect((await row(failing)).checkGate).toBe('UNDERWAY');
        expect(await healAudits(failing)).toEqual([]);
        expect((await row(healing)).submittedAt).not.toBeNull();
        const recorded = await prisma.lifecycleDriftReport.findMany({ where: { key: `process ${failing}` } });
        expect(recorded.map((r) => r.invariant).filter((i) => i in TRACK_DRIFT_CLASSES).sort()).toEqual(['track-check-gate', 'track-heal-failed']);
    });
});
