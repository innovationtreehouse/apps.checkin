/**
 * @jest-environment node
 */
import fs from 'fs';
import path from 'path';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { personActor, systemActor, type AuditActor } from '@/lib/auditActor';
import type { MembershipPayment, OrgMembershipStatus, PaymentPlanRequest, Prisma } from '@/generated/prisma/client';
import { deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';
import { applicationTracks } from '@/test-helpers/applicationTracks';

/**
 * The migration's backfill of MembershipPayment and PaymentPlanRequest, extracted between
 * its markers and run against rows and audit rows in the shapes today's code writes.
 */
const MIGRATION_SQL = path.join(__dirname, '../../../../prisma/migrations/20261218100000_membership_payments/migration.sql');
const TAG = 'membership-payments-test';
const at = (iso: string) => new Date(`2026-${iso}Z`);

function backfillStatements(): string[] {
    const block = fs.readFileSync(MIGRATION_SQL, 'utf8').split('-- >>> PAYMENT BACKFILL START')[1].split('-- >>> PAYMENT BACKFILL END')[0];
    const code = block.split('\n').filter((line) => !line.trim().startsWith('--')).join('\n');
    return code.split(';').map((s) => s.trim()).filter((s) => s.length > 0);
}

async function runBackfill(): Promise<void> {
    await prisma.$transaction(async (tx) => {
        for (const stmt of backfillStatements()) await tx.$executeRawUnsafe(stmt);
    }, { timeout: 60_000 });
}

let seq = 0;
const order = () => `${TAG}-order-${seq++}`;

async function household(status: OrgMembershipStatus = 'NONE') {
    const n = seq++;
    const home = await prisma.household.create({ data: { name: `${TAG} ${n}` } });
    const lead = await fixtureClient.person.create({ data: { name: `Lead ${n}`, email: `lead-${n}-${TAG}@example.com`, householdId: home.id, isHouseholdLead: true } });
    const membership = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: home.id, status } });
    return { membershipId: membership.id, leadId: lead.id };
}

async function decider() {
    const n = seq++;
    const home = await prisma.household.create({ data: { name: `${TAG} ${n}` } });
    const person = await fixtureClient.person.create({ data: { name: `Decider ${n}`, email: `decider-${n}-${TAG}@example.com`, isHouseholdLead: true, householdId: home.id } });
    return person.id;
}

const application = (membershipId: number, data: Partial<Prisma.OrgMembershipProcessCreateManyInput>) =>
    fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: membershipId, kind: 'INITIAL', ...applicationTracks('INITIAL', 'PENDING_PAYMENT'), membershipYear: 2026, ...data } });

async function audit(processId: number, actor: AuditActor, newData: Prisma.InputJsonObject, oldData: Prisma.InputJsonObject = {}, timestamp?: Date) {
    await prisma.auditLog.create({
        data: { ...actor, action: 'EDIT', tableName: 'OrgMembershipProcess', affectedEntityId: processId, oldData, newData, ...(timestamp ? { timestamp } : {}) },
    });
}

/** The audit row payment.ts settle writes when money is recorded. */
const storeSettle = (processId: number, timestamp?: Date) =>
    audit(processId, systemActor('webhook:shopify-order'), { status: 'PENDING_BG_CLEARANCE', via: 'payment', paid: true }, { status: 'PENDING_PAYMENT' }, timestamp);
const grantSettle = (processId: number, actorId: number, year: number) =>
    audit(processId, personActor(actorId), { status: 'ACTIVE', via: 'manual', grantedYear: year, reason: 'granted', appliesToYear: year, membershipYear: year }, { status: 'PENDING_PAYMENT' });
const certifySettle = (processId: number, actorId: number, year: number, extra: Prisma.InputJsonObject = {}, timestamp?: Date) =>
    audit(processId, personActor(actorId), { status: 'ACTIVE', via: 'manual', certificationNote: 'certified', appliesToYear: year, membershipYear: year, ...extra }, { status: 'PENDING_PAYMENT' }, timestamp);

/** The audit row refund.ts applyRefund writes. */
const refundAudit = (processId: number, actor: AuditActor, paidAt: Date, shopifyOrderId: string | null, reason: string, timestamp?: Date) =>
    audit(processId, actor, { status: 'PENDING_PAYMENT', paidAt: null, refundRecorded: true, reason }, { status: 'PENDING_BG_CLEARANCE', paidAt: paidAt.toISOString(), shopifyOrderId }, timestamp);

const paymentsOf = (processId: number) => prisma.membershipPayment.findMany({ where: { processId }, orderBy: { id: 'asc' } });
const paymentFor = (shopifyOrderId: string) => prisma.membershipPayment.findFirstOrThrow({ where: { shopifyOrderId } });
const requestsOf = (processId: number) => prisma.paymentPlanRequest.findMany({ where: { processId }, orderBy: { id: 'asc' } });

async function testProcessIds(): Promise<number[]> {
    const households = (await prisma.household.findMany({ where: { name: { startsWith: TAG } }, select: { id: true } })).map((h) => h.id);
    const memberships = (await prisma.orgMembership.findMany({ where: { householdId: { in: households } }, select: { id: true } })).map((m) => m.id);
    return (await prisma.orgMembershipProcess.findMany({ where: { orgMembershipId: { in: memberships } }, select: { id: true } })).map((p) => p.id);
}

async function wipe() {
    const processIds = await testProcessIds();
    await fixtureClient.membershipPayment.deleteMany({ where: { processId: { in: processIds } } });
    await fixtureClient.paymentPlanRequest.deleteMany({ where: { processId: { in: processIds } } });
    await prisma.paymentException.deleteMany({ where: { shopifyOrderId: { startsWith: TAG } } });
    await prisma.auditLog.deleteMany({ where: { tableName: 'OrgMembershipProcess', affectedEntityId: { in: processIds } } });
    await deleteProcessesWithDependents(fixtureClient, { where: { id: { in: processIds } } });
    const households = (await prisma.household.findMany({ where: { name: { startsWith: TAG } }, select: { id: true } })).map((h) => h.id);
    await prisma.orgMembership.deleteMany({ where: { householdId: { in: households } } });
    await prisma.person.deleteMany({ where: { email: { contains: TAG } } });
    await prisma.household.deleteMany({ where: { id: { in: households } } });
}

beforeEach(wipe);
afterAll(async () => {
    await wipe();
    // The backfill reads the whole database; nothing else writes these tables yet.
    await fixtureClient.membershipPayment.deleteMany({});
    await fixtureClient.paymentPlanRequest.deleteMany({});
    await prisma.$disconnect();
});

const refunded = { state: 'REFUNDED', paying: true };

describe('the current slot', () => {
    it('gives each paid application a paying row whose kind is its last settle', async () => {
        const deciderId = await decider();
        const store = await household();
        const storeOrder = order();
        const paidInStore = await application(store.membershipId, { status: 'PENDING_BG_CLEARANCE', paidAt: at('02-01T10:00:00'), appliesToYear: 2026, shopifyOrderId: storeOrder });
        await storeSettle(paidInStore.id);

        // A grant after a refunded store payment keeps the old order id and gets no order on its row.
        const granted = await household();
        const stale = order();
        const grant = await application(granted.membershipId, {
            status: 'ACTIVE', paidAt: at('02-02T10:00:00'), appliesToYear: 2026, shopifyOrderId: stale, manualPaymentById: deciderId, certificationNote: 'granted',
        });
        await storeSettle(grant.id);
        await refundAudit(grant.id, personActor(deciderId), at('01-15T00:00:00'), stale, 'refunded');
        await grantSettle(grant.id, deciderId, 2026);

        const certified = await household();
        const certify = await application(certified.membershipId, { status: 'ACTIVE', paidAt: at('02-03T10:00:00'), appliesToYear: 2027, manualPaymentById: deciderId, certificationNote: 'plan' });
        await certifySettle(certify.id, deciderId, 2027);

        await runBackfill();

        expect(await paymentsOf(paidInStore.id)).toEqual([expect.objectContaining({
            kind: 'STORE_ORDER', shopifyOrderId: storeOrder, membershipYear: 2026, recordedAt: at('02-01T10:00:00'), recordedById: null,
            certificationNote: null, paying: true, state: 'PAID', refundOwedAt: null, planRequestId: null,
        })]);
        const grantRows = await paymentsOf(grant.id);
        expect(grantRows.find((p) => p.state === 'PAID')).toMatchObject({
            kind: 'BOARD_GRANT', shopifyOrderId: null, recordedAt: at('02-02T10:00:00'), recordedById: deciderId, certificationNote: 'granted', paying: true,
        });
        expect(await paymentsOf(certify.id)).toEqual([expect.objectContaining({
            kind: 'PLAN_CERTIFIED', shopifyOrderId: null, membershipYear: 2027, recordedById: deciderId, certificationNote: 'plan', state: 'PAID',
        })]);
    });

    it('takes the kind from the columns when no settle audit row exists', async () => {
        const deciderId = await decider();
        const a = await household();
        const b = await household();
        const legacyOrder = order();
        const withOrder = await application(a.membershipId, { status: 'ACTIVE', paidAt: at('03-01T00:00:00'), shopifyOrderId: legacyOrder });
        const withoutOrder = await application(b.membershipId, { status: 'ACTIVE', paidAt: at('03-02T00:00:00'), manualPaymentById: deciderId });

        await runBackfill();

        expect(await paymentsOf(withOrder.id)).toEqual([expect.objectContaining({ kind: 'STORE_ORDER', shopifyOrderId: legacyOrder, membershipYear: null })]);
        expect(await paymentsOf(withoutOrder.id)).toEqual([expect.objectContaining({ kind: 'PLAN_CERTIFIED', recordedById: deciderId })]);
    });

    it('carries a denied household paid open application owed refund onto its paying row, and leaves the application as it was', async () => {
        const h = await household('DENIED');
        const app = await application(h.membershipId, {
            status: 'PENDING_BG_CLEARANCE', paidAt: at('04-01T00:00:00'), shopifyOrderId: order(), submittedAt: at('03-30T00:00:00'),
            contractSignedAt: at('03-31T00:00:00'), refundOwedAt: at('04-02T00:00:00'),
        });
        await storeSettle(app.id);
        const before = await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: app.id } });

        await runBackfill();

        expect(await paymentsOf(app.id)).toEqual([expect.objectContaining({ paying: true, state: 'PAID', refundOwedAt: at('04-02T00:00:00') })]);
        expect(await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: app.id } })).toEqual(before);
        expect(before.derivedStatus).toBe('PENDING_REFUND');
    });
});

describe('recorded refunds', () => {
    it('records a refunded order an overwrite left only in its audit row, with the refund time, actor and source', async () => {
        const deciderId = await decider();
        const h = await household();
        const first = order();
        const second = order();
        const app = await application(h.membershipId, { status: 'PENDING_BG_CLEARANCE', paidAt: at('05-10T00:00:00'), shopifyOrderId: second });
        await storeSettle(app.id);
        await refundAudit(app.id, personActor(deciderId), at('05-01T00:00:00'), first, 'paid by mistake', at('05-05T00:00:00'));
        await storeSettle(app.id);

        await runBackfill();

        expect(await paymentFor(first)).toMatchObject({
            ...refunded, processId: app.id, kind: 'STORE_ORDER', recordedAt: at('05-01T00:00:00'),
            refundedAt: at('05-05T00:00:00'), refundedById: deciderId, refundSource: 'BOARD', refundReason: 'paid by mistake',
        });
        expect(await paymentFor(second)).toMatchObject({ paying: true, state: 'PAID' });
    });

    it('marks a store refund report as the store source', async () => {
        const h = await household('DENIED');
        const refundedOrder = order();
        const app = await application(h.membershipId, { status: 'ARCHIVED', shopifyOrderId: refundedOrder, archivedAt: at('05-20T00:00:00'), archivedReason: 'DENIAL' });
        await storeSettle(app.id);
        await refundAudit(app.id, systemActor('webhook:shopify-refund'), at('05-11T00:00:00'), refundedOrder, `Store refund on order ${refundedOrder}`, at('05-20T00:00:00'));

        await runBackfill();

        expect(await paymentFor(refundedOrder)).toMatchObject({ ...refunded, refundSource: 'STORE', refundedById: null, refundedAt: at('05-20T00:00:00') });
    });

    it('marks an order recorded again after its refund as refunded, and leaves the application paid', async () => {
        const deciderId = await decider();
        const h = await household();
        const reused = order();
        const app = await application(h.membershipId, {
            status: 'PENDING_BG_CLEARANCE', paidAt: at('06-10T00:00:00'), shopifyOrderId: reused, submittedAt: at('06-01T00:00:00'), contractSignedAt: at('06-01T00:00:00'),
        });
        await storeSettle(app.id);
        await refundAudit(app.id, personActor(deciderId), at('06-02T00:00:00'), reused, 'refunded', at('06-03T00:00:00'));
        await storeSettle(app.id);
        const before = await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: app.id } });

        await runBackfill();

        expect(await paymentsOf(app.id)).toEqual([expect.objectContaining({
            ...refunded, shopifyOrderId: reused, recordedAt: at('06-10T00:00:00'), refundedAt: at('06-03T00:00:00'), refundSource: 'BOARD',
        })]);
        expect(await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: app.id } })).toEqual(before);
    });

    it('records each refunded grant or certified payment once, beside the payment that replaced it', async () => {
        const deciderId = await decider();
        const refunderId = await decider();
        const h = await household();
        // The refunds cleared paidAt; a third, certified payment holds the slot now.
        const app = await application(h.membershipId, { status: 'ACTIVE', paidAt: at('07-05T00:00:00'), appliesToYear: 2027, manualPaymentById: deciderId, certificationNote: 'certified' });
        await grantSettle(app.id, deciderId, 2026);
        await refundAudit(app.id, personActor(refunderId), at('07-01T00:00:00'), null, 'grant withdrawn', at('07-02T00:00:00'));
        await certifySettle(app.id, deciderId, 2026);
        await refundAudit(app.id, personActor(refunderId), at('07-03T00:00:00'), null, 'plan ended', at('07-04T00:00:00'));
        await certifySettle(app.id, deciderId, 2027);

        await runBackfill();

        const manual = { shopifyOrderId: null, recordedById: deciderId, refundedById: refunderId, refundSource: 'BOARD' };
        expect(await paymentsOf(app.id)).toEqual([
            expect.objectContaining({ kind: 'PLAN_CERTIFIED', paying: true, state: 'PAID', recordedAt: at('07-05T00:00:00'), membershipYear: 2027 }),
            expect.objectContaining({
                ...refunded, ...manual, kind: 'BOARD_GRANT', membershipYear: 2026, certificationNote: null,
                recordedAt: at('07-01T00:00:00'), refundedAt: at('07-02T00:00:00'), refundReason: 'grant withdrawn',
            }),
            expect.objectContaining({
                ...refunded, ...manual, kind: 'PLAN_CERTIFIED', membershipYear: 2026, certificationNote: 'certified',
                recordedAt: at('07-03T00:00:00'), refundedAt: at('07-04T00:00:00'), refundReason: 'plan ended',
            }),
        ]);
    });

    it('takes a refunded payment with no settle audit row and no order as certified', async () => {
        const deciderId = await decider();
        const h = await household();
        const app = await application(h.membershipId, { status: 'PENDING_PAYMENT' });
        await refundAudit(app.id, personActor(deciderId), at('07-06T00:00:00'), null, 'legacy refund', at('07-07T00:00:00'));

        await runBackfill();

        expect(await paymentsOf(app.id)).toEqual([expect.objectContaining({ ...refunded, kind: 'PLAN_CERTIFIED', recordedById: null, membershipYear: null })]);
    });

    it('times an order named by two refunds by the earliest', async () => {
        const deciderId = await decider();
        const h = await household();
        const named = order();
        const app = await application(h.membershipId, { status: 'PENDING_PAYMENT', shopifyOrderId: named });
        await storeSettle(app.id);
        await refundAudit(app.id, personActor(deciderId), at('08-01T00:00:00'), named, 'first', at('08-02T00:00:00'));
        await certifySettle(app.id, deciderId, 2026);
        await refundAudit(app.id, personActor(deciderId), at('08-03T00:00:00'), named, 'second', at('08-04T00:00:00'));

        await runBackfill();

        expect(await prisma.membershipPayment.count({ where: { shopifyOrderId: named } })).toBe(1);
        expect(await paymentFor(named)).toMatchObject({ refundedAt: at('08-02T00:00:00'), refundReason: 'first' });
    });
});

describe('leftover order ids', () => {
    it('records an order id with no payment and no refund audit row as refunded at an unknown time', async () => {
        const deciderId = await decider();
        const unpaid = await household();
        const leftover = order();
        const app = await application(unpaid.membershipId, { status: 'PENDING_PAYMENT', shopifyOrderId: leftover });
        // A manual payment whose slot still holds an order no refund names.
        const manual = await household();
        const stale = order();
        const certified = await application(manual.membershipId, { status: 'ACTIVE', paidAt: at('09-01T00:00:00'), shopifyOrderId: stale, manualPaymentById: deciderId });
        await certifySettle(certified.id, deciderId, 2026);

        await runBackfill();

        const unknown = { ...refunded, kind: 'STORE_ORDER', refundSource: 'UNKNOWN', refundedAt: null, refundedById: null, recordedAt: null, membershipYear: null };
        expect(await paymentsOf(app.id)).toEqual([expect.objectContaining({ ...unknown, shopifyOrderId: leftover })]);
        expect(await paymentFor(stale)).toMatchObject({ ...unknown, processId: certified.id });
        expect((await paymentsOf(certified.id)).find((p) => p.state === 'PAID')).toMatchObject({ kind: 'PLAN_CERTIFIED', shopifyOrderId: null });
    });
});

describe('open duplicates', () => {
    it('gives each unresolved duplicate its own non-paying row, and none to a resolved one', async () => {
        const h = await household();
        const paid = order();
        const app = await application(h.membershipId, { status: 'ACTIVE', paidAt: at('10-01T00:00:00'), shopifyOrderId: paid });
        await storeSettle(app.id);
        const [open, acknowledged, resolved] = [order(), order(), order()];
        const exception = (shopifyOrderId: string, status: 'OPEN' | 'ACKNOWLEDGED' | 'RESOLVED') =>
            prisma.paymentException.create({ data: { kind: 'DUPLICATE_MEMBERSHIP_PAYMENT', status, shopifyOrderId, processId: app.id, detectedAt: at('10-02T00:00:00') } });
        await exception(open, 'OPEN');
        await exception(acknowledged, 'ACKNOWLEDGED');
        await exception(resolved, 'RESOLVED');
        // A duplicate raised on the order the application already holds gets no second row.
        await exception(paid, 'OPEN');

        await runBackfill();

        for (const id of [open, acknowledged]) {
            expect(await paymentFor(id)).toMatchObject({ processId: app.id, kind: 'STORE_ORDER', paying: false, state: 'PAID', refundOwedAt: null, recordedAt: at('10-02T00:00:00') });
        }
        expect(await prisma.membershipPayment.count({ where: { shopifyOrderId: resolved } })).toBe(0);
        expect(await prisma.membershipPayment.count({ where: { shopifyOrderId: paid } })).toBe(1);
    });
});

describe('plan requests', () => {
    it('opens a request for each set flag, with its year or else the application year', async () => {
        const a = await household();
        const b = await household();
        const withYear = await application(a.membershipId, { isPaymentPlanRequested: true, paymentPlanYear: 2027, scholarshipRequestKind: 'SCHOLARSHIP', stageEnteredAt: at('11-01T00:00:00') });
        const legacy = await application(b.membershipId, { isPaymentPlanRequested: true, membershipYear: 2025, stageEnteredAt: at('11-02T00:00:00') });

        await runBackfill();

        expect(await requestsOf(withYear.id)).toEqual([expect.objectContaining({
            kind: 'SCHOLARSHIP', year: 2027, requestedAt: at('11-01T00:00:00'), requestedById: null, outcome: null, state: 'REQUESTED', decidedAt: null,
        })]);
        expect(await requestsOf(legacy.id)).toEqual([expect.objectContaining({ kind: null, year: 2025, requestedAt: at('11-02T00:00:00'), state: 'REQUESTED' })]);
    });

    it('rebuilds each decision from its audit row, and links an approval to the paying row it settled', async () => {
        const financeId = await decider();
        const h = await household();
        const app = await application(h.membershipId, {
            status: 'ACTIVE', paidAt: at('12-05T00:00:00'), appliesToYear: 2026, manualPaymentById: financeId, certificationNote: 'plan agreed', paymentPlanYear: 2026, scholarshipRequestKind: 'PAYMENT_PLAN',
        });
        await audit(app.id, personActor(h.leadId), { status: 'PENDING_PAYMENT' }, { status: 'PENDING_EXTERNAL_ACTION' }, at('12-01T00:00:00'));
        await audit(app.id, personActor(financeId), { paymentPlanDenied: true, isPaymentPlanRequested: false }, {}, at('12-02T00:00:00'));
        await certifySettle(app.id, financeId, 2026, { paymentPlanApproved: true, isPaymentPlanRequested: false, certificationNote: 'plan agreed' }, at('12-05T00:00:00'));

        await runBackfill();

        const [refusal, approval] = await requestsOf(app.id);
        expect(refusal).toMatchObject({ outcome: 'REFUSED', state: 'REFUSED', decidedById: financeId, decidedAt: at('12-02T00:00:00'), requestedAt: at('12-01T00:00:00'), year: 2026, kind: null, reason: null });
        expect(approval).toMatchObject({ outcome: 'APPROVED', state: 'APPROVED', decidedById: financeId, decidedAt: at('12-05T00:00:00'), requestedAt: at('12-01T00:00:00'), year: 2026, reason: 'plan agreed' });
        expect(await paymentsOf(app.id)).toEqual([expect.objectContaining({ kind: 'PLAN_CERTIFIED', paying: true, planRequestId: approval.id })]);
    });

    it('leaves an approval unlinked once a later settle replaced its payment', async () => {
        const financeId = await decider();
        const h = await household();
        const app = await application(h.membershipId, { status: 'ACTIVE', paidAt: at('12-10T00:00:00'), appliesToYear: 2026, shopifyOrderId: order(), paymentPlanYear: 2026 });
        await certifySettle(app.id, financeId, 2026, { paymentPlanApproved: true }, at('12-06T00:00:00'));
        await refundAudit(app.id, personActor(financeId), at('12-06T00:00:00'), null, 'plan ended', at('12-07T00:00:00'));
        await storeSettle(app.id, at('12-10T00:00:00'));

        await runBackfill();

        expect(await requestsOf(app.id)).toEqual([expect.objectContaining({ outcome: 'APPROVED', decidedAt: at('12-06T00:00:00') })]);
        expect((await paymentsOf(app.id)).map((p) => p.planRequestId)).toEqual([null, null]);
    });

    it('records an approval known only from the application columns, linked to its paying row', async () => {
        const financeId = await decider();
        const h = await household();
        const app = await application(h.membershipId, { status: 'ACTIVE', paidAt: at('12-08T00:00:00'), manualPaymentById: financeId, paymentPlanYear: 2026 });

        await runBackfill();

        const [approval] = await requestsOf(app.id);
        expect(approval).toMatchObject({ outcome: 'APPROVED', decidedById: financeId, decidedAt: at('12-08T00:00:00'), requestedAt: at('12-08T00:00:00'), year: 2026 });
        expect(await paymentsOf(app.id)).toEqual([expect.objectContaining({ kind: 'PLAN_CERTIFIED', planRequestId: approval.id })]);
    });
});

describe('people merged away', () => {
    it('records no person id whose person row is gone', async () => {
        const gone = await decider();
        await prisma.person.delete({ where: { id: gone } });
        const h = await household();
        const app = await application(h.membershipId, { status: 'ACTIVE', paidAt: at('12-21T00:00:00'), manualPaymentById: gone, paymentPlanYear: 2026 });
        await grantSettle(app.id, gone, 2026);
        await refundAudit(app.id, personActor(gone), at('12-19T00:00:00'), null, 'grant withdrawn', at('12-20T00:00:00'));
        await audit(app.id, personActor(gone), { paymentPlanDenied: true });
        await certifySettle(app.id, gone, 2026, { paymentPlanApproved: true }, at('12-21T00:00:00'));

        await runBackfill();

        const payments = await paymentsOf(app.id);
        expect(payments).toHaveLength(2);
        for (const p of payments) expect({ recordedById: p.recordedById, refundedById: p.refundedById }).toEqual({ recordedById: null, refundedById: null });
        const requests = await requestsOf(app.id);
        expect(requests.map((r) => [r.outcome, r.decidedById])).toEqual([['REFUSED', null], ['APPROVED', null]]);
    });
});

describe('a second run', () => {
    it('creates and changes nothing', async () => {
        const financeId = await decider();
        const h = await household();
        const other = await household();
        const first = order();
        const leftover = order();
        const duplicate = order();
        const app = await application(h.membershipId, { status: 'ACTIVE', paidAt: at('12-20T00:00:00'), shopifyOrderId: order(), paymentPlanYear: 2026 });
        await storeSettle(app.id);
        await refundAudit(app.id, personActor(financeId), at('12-11T00:00:00'), first, 'refunded');
        await refundAudit(app.id, personActor(financeId), at('12-12T00:00:00'), null, 'plan ended');
        await audit(app.id, personActor(financeId), { paymentPlanDenied: true });
        await prisma.paymentException.create({ data: { kind: 'DUPLICATE_MEMBERSHIP_PAYMENT', shopifyOrderId: duplicate, processId: app.id } });
        await application(other.membershipId, { shopifyOrderId: leftover, isPaymentPlanRequested: true });
        const ids = await testProcessIds();
        const snapshot = async (): Promise<[MembershipPayment[], PaymentPlanRequest[]]> => Promise.all([
            prisma.membershipPayment.findMany({ where: { processId: { in: ids } }, orderBy: { id: 'asc' } }),
            prisma.paymentPlanRequest.findMany({ where: { processId: { in: ids } }, orderBy: { id: 'asc' } }),
        ]);

        await runBackfill();
        const once = await snapshot();
        await runBackfill();

        expect(once[0]).toHaveLength(5);
        expect(once[1]).toHaveLength(2);
        expect(await snapshot()).toEqual(once);
    });
});
