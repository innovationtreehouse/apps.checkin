/**
 * @jest-environment node
 */
/**
 * A refunded order never activates a membership; the app stops and raises it to
 * the Board. Covers both activation paths: a late orders/paid after the refund
 * (payment-first) and a second approval after the refund (check-last).
 */

import { attest, boardResetReview } from '@/lib/membership/review';
import { settleHouseholdBg } from '@/lib/membership/settleHouseholdBg';
import { activateByProcessId } from '@/lib/membership/payment';
import { raiseReversalByOrderId } from '@/lib/finance/reconcile/reversals';
import { isOrderReversed, ORDER_REVERSAL_ADVISORY_CLASS, recordReversal } from '@/lib/finance/reconcile/exceptions';
import { raiseMembershipPaymentOutcome } from '@/lib/finance/reconcile/membership';
import { clearWonDispute } from '@/lib/finance/reconcile/wonDispute';
import { resetTokenCache } from '@/lib/shopify/client';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { roleRows } from '@/lib/dev/fixtureRoles';
import { setBgRecheckPolicy } from '@/test-helpers/boardSettings';
import { sendEmail } from '@/lib/email';
import { Client } from 'pg';

import { TEST_MEMBERSHIP_YEAR } from '@/test-helpers/membershipYear';
import { deleteMembershipsWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';
import { applicationTracks } from '@/test-helpers/applicationTracks';
import { holdApplication } from '@/test-helpers/heldApplication';
// The won dispute's balance records live in the Shopify mirror, which this tier does not run.
jest.mock('@/lib/shopifyRead/client', () => ({
    ...jest.requireActual('@/lib/shopifyRead/client'),
    orderDisputesReturned: jest.fn().mockResolvedValue(true),
}));
jest.mock('@/lib/email', () => ({
    sendEmail: jest.fn().mockResolvedValue(true),
    runPaced: (tasks: Array<() => Promise<unknown>>) => Promise.all(tasks.map((t) => t())),
}));

const TAG = 'refund-gate-test';
const orderId = (label: string) => `${TAG}-${label}-${Math.random().toString(36).slice(2)}`;

async function makePerson(label: string, extra: { isBackgroundCheckReviewer?: boolean; isBoardMember?: boolean }) {
    const p = await fixtureClient.person.create({
        data: { email: `${label}-${TAG}@example.com`, name: label, ...extra, roles: roleRows(extra), isHouseholdLead: true, household: { create: { name: `${label} HH ${TAG}` } } },
    });
    return p.id;
}

/** A household with one lead, a NONE membership, an INITIAL process in the given state, and its check review naming the lead. */
async function makeApplicant(data: { status: 'PENDING_PAYMENT' | 'PENDING_BG_CLEARANCE' | 'PENDING_BG_REVIEW' | 'BLOCKED'; paid?: boolean; bgCleared?: boolean; shopifyOrderId?: string }) {
    const hh = await prisma.household.create({ data: { name: `Applicant ${TAG} ${Math.random()}` } });
    const lead = await fixtureClient.person.create({ data: { email: `lead-${Math.random()}-${TAG}@example.com`, name: 'Lead', isHouseholdLead: true, householdId: hh.id } });
    const m = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: hh.id, status: 'NONE' } });
    const now = new Date();
    const proc = await prisma.orgMembershipProcess.create({
        data: {
            orgMembershipId: m.id,
            kind: 'INITIAL',
            membershipYear: TEST_MEMBERSHIP_YEAR,
            status: data.status,
            contractSignedAt: now,
            bgConsentAt: now,
            bgClearedAt: data.bgCleared ? now : null,
            paidAt: data.paid ? now : null,
            shopifyOrderId: data.shopifyOrderId ?? null,
        },
    });
    const review = await fixtureClient.orgMembershipProcess.create({
        data: { kind: 'PERSON_BG', subjectPersonId: lead.id, requestedForHouseholdId: hh.id, ...applicationTracks('PERSON_BG', 'PENDING_BG_REVIEW'), bgConsentAt: now },
    });
    return { processId: proc.id, reviewId: review.id, orgMembershipId: m.id, leadId: lead.id };
}

const processOf = (id: number) => prisma.orgMembershipProcess.findUnique({ where: { id } });
const membershipStatusOf = async (id: number) => (await prisma.orgMembership.findUnique({ where: { id } }))?.status;
// Decision emails go through the email outbox; the rest through the mocked sendEmail.
let emailsSince = new Date();
const startEmailWindow = () => {
    (sendEmail as jest.Mock).mockClear();
    emailsSince = new Date();
};
const emailed = async (text: string) =>
    (sendEmail as jest.Mock).mock.calls.some((args: unknown[]) => args.some((a) => typeof a === 'string' && a.includes(text)))
    || (await prisma.emailOutbox.count({ where: { createdAt: { gte: emailsSince }, OR: [{ subject: { contains: text } }, { html: { contains: text } }] } })) > 0;

async function wipe() {
    await prisma.emailOutbox.deleteMany({ where: { recipient: { contains: TAG } } });
    await prisma.paymentException.deleteMany({ where: { shopifyOrderId: { startsWith: `${TAG}-` } } });
    await prisma.orderReversal.deleteMany({ where: { shopifyOrderId: { startsWith: `${TAG}-` } } });
    const hhs = await prisma.household.findMany({ where: { name: { contains: TAG } }, select: { id: true } });
    const ids = hhs.map((h) => h.id);
    if (ids.length) {
        const processes = { OR: [{ orgMembership: { householdId: { in: ids } } }, { requestedForHouseholdId: { in: ids } }] };
        await prisma.backgroundCheckAttestation.deleteMany({ where: { process: processes } });
        await deleteProcessesWithDependents(fixtureClient, { where: processes });
        await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: ids } });
        await prisma.person.deleteMany({ where: { householdId: { in: ids } } });
        await prisma.household.deleteMany({ where: { id: { in: ids } } });
    }
}

describe('a refunded order never activates', () => {
    let revA: number, revB: number, board: number;
    let restorePolicy: () => Promise<void> = async () => {};

    beforeAll(async () => {
        await wipe();
        restorePolicy = await setBgRecheckPolicy();
        await prisma.boardSettings.update({ where: { id: 1 }, data: { boardEmailAddress: `board-list-${TAG}@example.com` } });
        revA = await makePerson('RevA', { isBackgroundCheckReviewer: true });
        revB = await makePerson('RevB', { isBackgroundCheckReviewer: true });
        board = await makePerson('Board', { isBoardMember: true });
    });
    beforeEach(startEmailWindow);
    afterAll(async () => {
        await wipe();
        await restorePolicy();
        await prisma.$disconnect();
    });

    it('path A: a refund before orders/paid is kept, and the late orders/paid is raised, not applied', async () => {
        const oid = orderId('A');
        const { processId, orgMembershipId } = await makeApplicant({ status: 'PENDING_PAYMENT', bgCleared: true });

        // The refund matches no application yet.
        expect(await raiseReversalByOrderId(oid, 'REFUND', [], `${oid}-r1`)).toBe(false);

        // A retried orders/paid carries the original paid payload.
        const { outcome } = await activateByProcessId(processId, oid, { appliesToYear: 2026 });
        await raiseMembershipPaymentOutcome(outcome, { shopifyOrderId: oid, processId });

        expect(outcome).toBe('refunded');
        const proc = await processOf(processId);
        expect(proc?.status).toBe('PENDING_PAYMENT');
        expect(proc?.paidAt).toBeNull();
        expect(await membershipStatusOf(orgMembershipId)).toBe('NONE');
        const ex = await prisma.paymentException.findFirst({ where: { kind: 'REVERSED_BEFORE_ACTIVATION', processId } });
        expect(ex?.severity).toBe('CRITICAL');
        expect(await emailed('Payment problem (REVERSED_BEFORE_ACTIVATION)')).toBe(true);
    });

    it('path B: a refund on a paid application waiting on its check is CRITICAL, and the second approval does not activate', async () => {
        const oid = orderId('B');
        const { processId, reviewId, orgMembershipId } = await makeApplicant({ status: 'PENDING_BG_CLEARANCE', paid: true, shopifyOrderId: oid });

        expect(await raiseReversalByOrderId(oid, 'REFUND', [], `${oid}-r1`)).toBe(true);
        const refund = await prisma.paymentException.findFirst({ where: { kind: 'REFUND', processId } });
        expect(refund?.severity).toBe('CRITICAL');
        expect(await emailed('Payment problem (REFUND)')).toBe(true);

        await attest(revA, reviewId, { result: 'APPROVE' });
        await attest(revB, reviewId, { result: 'APPROVE' });

        const proc = await processOf(processId);
        expect(proc?.status).toBe('PENDING_BG_CLEARANCE');
        expect(proc?.bgClearedAt).toBeTruthy();
        expect(await membershipStatusOf(orgMembershipId)).toBe('NONE');
        expect(await prisma.paymentException.count({ where: { kind: 'REVERSED_BEFORE_ACTIVATION', processId } })).toBe(1);
    });

    it('a dispute the Board records as won lets the held application activate, and a later refund blocks the order again', async () => {
        const oid = orderId('won');
        const { processId, reviewId, orgMembershipId } = await makeApplicant({ status: 'PENDING_BG_CLEARANCE', paid: true, shopifyOrderId: oid });
        expect(await raiseReversalByOrderId(oid, 'CHARGEBACK')).toBe(true);
        await attest(revA, reviewId, { result: 'APPROVE' });
        await attest(revB, reviewId, { result: 'APPROVE' });
        expect((await processOf(processId))?.status).toBe('PENDING_BG_CLEARANCE');
        const chargeback = await prisma.paymentException.findFirstOrThrow({ where: { kind: 'CHARGEBACK', processId } });

        expect(await clearWonDispute(chargeback.id, board, 'Bank ruled for us')).toEqual([processId]);

        const proc = await processOf(processId);
        expect(proc?.status).toBe('ACTIVE');
        expect(proc?.paymentReversedAt).toBeNull();
        expect(await membershipStatusOf(orgMembershipId)).not.toBe('NONE');
        expect((await prisma.paymentException.findUniqueOrThrow({ where: { id: chargeback.id } })).status).toBe('RESOLVED');
        expect(await isOrderReversed(prisma, oid)).toBe(false);

        await recordReversal(oid, 'REFUND');
        expect(await isOrderReversed(prisma, oid)).toBe(true);
    });

    describe('a refund Shopify has made and not reported', () => {
        const realFetch = global.fetch;
        const shopifyAnswers = (order: () => Response) => {
            resetTokenCache();
            global.fetch = jest.fn(async (url: string | URL | Request) =>
                String(url).includes('access_token') ? new Response(JSON.stringify({ access_token: 't' })) : order(),
            ) as typeof fetch;
        };
        const refundedOrder = () => new Response(JSON.stringify({
            data: { order: { displayFinancialStatus: 'REFUNDED', cancelledAt: null, totalRefundedSet: { shopMoney: { amount: '50.00' } } } },
        }));

        beforeAll(() => {
            process.env.SHOPIFY_STORE_DOMAIN = 'store.example.com';
            process.env.SHOPIFY_CLIENT_ID = 'id';
            process.env.SHOPIFY_CLIENT_SECRET = 'secret';
        });
        afterAll(() => {
            delete process.env.SHOPIFY_STORE_DOMAIN;
            delete process.env.SHOPIFY_CLIENT_ID;
            delete process.env.SHOPIFY_CLIENT_SECRET;
        });
        afterEach(() => {
            global.fetch = realFetch;
        });

        it('orders/paid is refused and raised', async () => {
            const oid = orderId('unreported-paid');
            const { processId, orgMembershipId } = await makeApplicant({ status: 'PENDING_PAYMENT', bgCleared: true });
            shopifyAnswers(refundedOrder);

            const { outcome } = await activateByProcessId(processId, oid, { appliesToYear: 2026 });

            expect(outcome).toBe('refunded');
            expect((await processOf(processId))?.paidAt).toBeNull();
            expect(await membershipStatusOf(orgMembershipId)).toBe('NONE');
        });

        it('the second approval on a paid application holds it instead of activating', async () => {
            const oid = orderId('unreported-clear');
            const { processId, reviewId, orgMembershipId } = await makeApplicant({ status: 'PENDING_BG_CLEARANCE', paid: true, shopifyOrderId: oid });
            shopifyAnswers(refundedOrder);

            await attest(revA, reviewId, { result: 'APPROVE' });
            await attest(revB, reviewId, { result: 'APPROVE' });

            expect((await processOf(processId))?.status).toBe('PENDING_BG_CLEARANCE');
            expect(await membershipStatusOf(orgMembershipId)).toBe('NONE');
        });

        it('when Shopify cannot answer, a payment throws and a clearance leaves the paid application unactivated', async () => {
            const oid = orderId('outage');
            const unpaid = await makeApplicant({ status: 'PENDING_PAYMENT', bgCleared: true });
            const paid = await makeApplicant({ status: 'PENDING_BG_CLEARANCE', paid: true, shopifyOrderId: oid });
            shopifyAnswers(() => new Response('down', { status: 503 }));

            await expect(activateByProcessId(unpaid.processId, oid, { appliesToYear: 2026 })).rejects.toThrow();
            // The reviewers' decisions are about the person and save; the household's settle fails and becomes a stuck item.
            await attest(revA, paid.reviewId, { result: 'APPROVE' });
            await attest(revB, paid.reviewId, { result: 'APPROVE' });

            expect((await processOf(unpaid.processId))?.status).toBe('PENDING_PAYMENT');
            const app = await processOf(paid.processId);
            expect(app?.status).toBe('PENDING_BG_CLEARANCE');
            expect(app?.bgClearedAt).toBeNull();
            expect(app?.bgSettleFailedAt).not.toBeNull();
            expect(await membershipStatusOf(paid.orgMembershipId)).toBe('NONE');
        });

        it('holds a paid application on a refunded order, its lead dated and another adult rejected', async () => {
            const oid = orderId('rejected-refunded');
            const hh = await prisma.household.create({ data: { name: `Rejected ${TAG} ${Math.random()}` } });
            await fixtureClient.person.create({ data: { email: `lead-${Math.random()}-${TAG}@example.com`, name: 'Lead', householdId: hh.id, isHouseholdLead: true, lastBackgroundCheck: new Date() } });
            const adult = await fixtureClient.person.create({ data: { email: `adult-${Math.random()}-${TAG}@example.com`, name: 'Adult', householdId: hh.id } });
            const m = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: hh.id, status: 'NONE' } });
            const now = new Date();
            const proc = await fixtureClient.orgMembershipProcess.create({
                data: { orgMembershipId: m.id, kind: 'INITIAL', membershipYear: TEST_MEMBERSHIP_YEAR, ...applicationTracks('INITIAL', 'PENDING_BG_CLEARANCE'), contractSignedAt: now, bgConsentAt: now, paidAt: now, shopifyOrderId: oid },
            });
            await fixtureClient.orgMembershipProcess.create({ data: { kind: 'PERSON_BG', subjectPersonId: adult.id, requestedForHouseholdId: hh.id, ...applicationTracks('PERSON_BG', 'BLOCKED'), bgConsentAt: now } });
            shopifyAnswers(refundedOrder);

            await settleHouseholdBg(hh.id);

            expect((await processOf(proc.id))?.status).toBe('PENDING_BG_CLEARANCE');
            expect(await membershipStatusOf(m.id)).toBe('NONE');
        });

        describe('on a paid application blocked by a rejection, then lifted after the refund', () => {
            /** A cleared lead and an adult whose review blocks the paid application. */
            async function blockPaid(oid: string) {
                const hh = await prisma.household.create({ data: { name: `Lifted ${TAG} ${Math.random()}` } });
                await fixtureClient.person.create({ data: { email: `lead-${Math.random()}-${TAG}@example.com`, name: 'Lead', householdId: hh.id, isHouseholdLead: true, lastBackgroundCheck: new Date() } });
                const adult = await fixtureClient.person.create({ data: { email: `adult-${Math.random()}-${TAG}@example.com`, name: 'Adult', householdId: hh.id } });
                const m = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: hh.id, status: 'NONE' } });
                const now = new Date();
                const proc = await fixtureClient.orgMembershipProcess.create({
                    data: { orgMembershipId: m.id, kind: 'INITIAL', membershipYear: TEST_MEMBERSHIP_YEAR, ...applicationTracks('INITIAL', 'PENDING_BG_CLEARANCE'), contractSignedAt: now, bgConsentAt: now, paidAt: now, shopifyOrderId: oid },
                });
                const review = await fixtureClient.orgMembershipProcess.create({
                    data: { kind: 'PERSON_BG', subjectPersonId: adult.id, requestedForHouseholdId: hh.id, ...applicationTracks('PERSON_BG', 'BLOCKED'), bgConsentAt: now },
                });
                shopifyAnswers(unrefundedOrder);
                await holdApplication(fixtureClient, proc.id, [review.id]);
                return { processId: proc.id, orgMembershipId: m.id, householdId: hh.id, adultId: adult.id, reviewId: review.id };
            }
            /** The blocked application, then the rejected adult leaves and the review is reset, lifting the block. */
            async function blockThenLift(oid: string) {
                const { adultId, reviewId, ...app } = await blockPaid(oid);
                const elsewhere = await prisma.household.create({ data: { name: `Elsewhere ${TAG} ${Math.random()}` } });
                await fixtureClient.person.update({ where: { id: adultId }, data: { isHouseholdLead: true, householdId: elsewhere.id } });
                await fixtureClient.orgMembershipProcess.update({ where: { id: reviewId }, data: applicationTracks('PERSON_BG', 'PENDING_BG_REVIEW') });
                await prisma.auditLog.create({ data: { actorId: 0, action: 'EDIT', tableName: 'OrgMembershipProcess', affectedEntityId: reviewId, oldData: { status: 'BLOCKED' }, newData: { status: 'PENDING_BG_REVIEW', action: 'board reset' } } });
                return app;
            }
            const unrefundedOrder = () => new Response(JSON.stringify({
                data: { order: { displayFinancialStatus: 'PAID', cancelledAt: null, totalRefundedSet: { shopMoney: { amount: '0.00' } } } },
            }));

            it('holds it at clearance and raises the refund instead of activating', async () => {
                const oid = orderId('lifted-refunded');
                const { processId, orgMembershipId, householdId } = await blockThenLift(oid);
                shopifyAnswers(refundedOrder);

                expect(await settleHouseholdBg(householdId)).toEqual(['resumed', 'cleared']);

                expect((await processOf(processId))?.status).toBe('PENDING_BG_CLEARANCE');
                expect(await membershipStatusOf(orgMembershipId)).toBe('NONE');
                expect(await isOrderReversed(prisma, oid)).toBe(true);
                expect(await prisma.paymentException.count({ where: { kind: 'REVERSED_BEFORE_ACTIVATION', processId, severity: 'CRITICAL' } })).toBe(1);
            });

            it('activates it when the order was not refunded', async () => {
                const { processId, orgMembershipId, householdId } = await blockThenLift(orderId('lifted-paid'));

                expect(await settleHouseholdBg(householdId)).toEqual(['resumed', 'cleared']);

                expect((await processOf(processId))?.status).toBe('ACTIVE');
                expect(await membershipStatusOf(orgMembershipId)).toBe('ACTIVE');
            });

            it('does not ask Shopify while the block holds', async () => {
                const { processId, householdId } = await blockPaid(orderId('held-outage'));
                shopifyAnswers(() => new Response('down', { status: 503 }));

                expect(await settleHouseholdBg(householdId)).toEqual([]);

                expect((await processOf(processId))?.status).toBe('BLOCKED');
                expect(global.fetch).not.toHaveBeenCalled();
            });

            it('activates when a new rejection lands while the order is read', async () => {
                const { processId, orgMembershipId, householdId } = await blockThenLift(orderId('lifted-reblocked'));
                const adult = await fixtureClient.person.create({ data: { email: `late-${Math.random()}-${TAG}@example.com`, name: 'Late', householdId } });
                resetTokenCache();
                global.fetch = jest.fn(async (url: string | URL | Request) => {
                    if (String(url).includes('access_token')) return new Response(JSON.stringify({ access_token: 't' }));
                    await fixtureClient.orgMembershipProcess.create({ data: { kind: 'PERSON_BG', subjectPersonId: adult.id, requestedForHouseholdId: householdId, ...applicationTracks('PERSON_BG', 'BLOCKED'), bgConsentAt: new Date() } });
                    return unrefundedOrder();
                }) as typeof fetch;

                expect(await settleHouseholdBg(householdId)).toEqual(['resumed', 'cleared']);

                expect((await processOf(processId))?.status).toBe('ACTIVE');
                expect(await membershipStatusOf(orgMembershipId)).toBe('ACTIVE');
            });

            it('leaves it blocked when Shopify cannot answer', async () => {
                const { processId, orgMembershipId, householdId } = await blockThenLift(orderId('lifted-outage'));
                shopifyAnswers(() => new Response('down', { status: 503 }));

                await expect(settleHouseholdBg(householdId)).rejects.toThrow();

                expect((await processOf(processId))?.status).toBe('BLOCKED');
                expect(await membershipStatusOf(orgMembershipId)).toBe('NONE');
            });
        });
    });

    it('path B: the Board resolving the refund flag before clearance still does not activate', async () => {
        const oid = orderId('Bres');
        const { processId, reviewId, orgMembershipId } = await makeApplicant({ status: 'PENDING_BG_CLEARANCE', paid: true, shopifyOrderId: oid });

        await raiseReversalByOrderId(oid, 'REFUND', [], `${oid}-r1`);
        await prisma.paymentException.updateMany({
            where: { kind: 'REFUND', processId },
            data: { status: 'RESOLVED', resolvedAt: new Date(), resolvedById: board, resolutionNote: 'noted' },
        });
        startEmailWindow();

        await attest(revA, reviewId, { result: 'APPROVE' });
        await attest(revB, reviewId, { result: 'APPROVE' });

        expect((await processOf(processId))?.status).toBe('PENDING_BG_CLEARANCE');
        expect(await membershipStatusOf(orgMembershipId)).toBe('NONE');
        expect(await prisma.paymentException.count({ where: { kind: 'REVERSED_BEFORE_ACTIVATION', processId, severity: 'CRITICAL' } })).toBe(1);
        // Neither the welcome nor the payment-open notice goes to the family.
        expect(await emailed('Welcome to the Treehouse')).toBe(false);
        expect(await emailed('you can now pay your membership dues')).toBe(false);
    });

    it('a paid, blocked, refunded application whose rejector changes to approve holds at the second approval instead of activating', async () => {
        const oid = orderId('Blk');
        const { processId, reviewId, orgMembershipId } = await makeApplicant({ status: 'PENDING_BG_CLEARANCE', paid: true, shopifyOrderId: oid });
        await attest(revA, reviewId, { result: 'REJECT', note: 'concern' });

        await raiseReversalByOrderId(oid, 'REFUND', [], `${oid}-r1`);
        await prisma.paymentException.updateMany({ where: { kind: 'REFUND', processId }, data: { status: 'RESOLVED', resolvedAt: new Date() } });

        await attest(revA, reviewId, { result: 'APPROVE' });
        expect((await processOf(processId))?.status).toBe('PENDING_BG_CLEARANCE');
        await attest(revB, reviewId, { result: 'APPROVE' });

        expect((await processOf(processId))?.status).toBe('PENDING_BG_CLEARANCE');
        expect(await membershipStatusOf(orgMembershipId)).toBe('NONE');
        expect(await prisma.paymentException.count({ where: { kind: 'REVERSED_BEFORE_ACTIVATION', processId, severity: 'CRITICAL' } })).toBe(1);
    });

    it('a legacy paid PENDING_BG_REVIEW application on a refunded order is held at clearance, not activated', async () => {
        const oid = orderId('Rev');
        const { processId, reviewId, orgMembershipId } = await makeApplicant({ status: 'PENDING_BG_REVIEW', paid: true, shopifyOrderId: oid });

        expect(await raiseReversalByOrderId(oid, 'REFUND', [], `${oid}-r1`)).toBe(true);
        expect((await prisma.paymentException.findFirst({ where: { kind: 'REFUND', processId } }))?.severity).toBe('CRITICAL');

        await attest(revA, reviewId, { result: 'APPROVE' });
        await attest(revB, reviewId, { result: 'APPROVE' });

        const proc = await processOf(processId);
        expect(proc?.status).toBe('PENDING_BG_CLEARANCE');
        expect(proc?.bgClearedAt).toBeTruthy();
        expect(await membershipStatusOf(orgMembershipId)).toBe('NONE');
        expect(await prisma.paymentException.count({ where: { kind: 'REVERSED_BEFORE_ACTIVATION', processId, severity: 'CRITICAL' } })).toBe(1);
        expect(await emailed('Welcome to the Treehouse')).toBe(false);
    });

    it('a refund arriving while a payment holds the order waits for it, then finds the application', async () => {
        const oid = orderId('race');
        const { processId } = await makeApplicant({ status: 'PENDING_PAYMENT' });
        let release!: () => void;
        const released = new Promise<void>((r) => (release = r));
        let lockHeld!: () => void;
        const locked = new Promise<void>((r) => (lockHeld = r));
        // The payment's settle(): reads the order unreversed, then records it on the application.
        const payment = prisma.$transaction(async (tx) => {
            expect(await isOrderReversed(tx, oid)).toBe(false);
            lockHeld();
            await released;
            await tx.orgMembershipProcess.update({ where: { id: processId }, data: { ...applicationTracks('INITIAL', 'PENDING_BG_CLEARANCE'), paidAt: new Date(), shopifyOrderId: oid } });
        }, { timeout: 20_000 });
        await locked;

        let finished = false;
        const refund = raiseReversalByOrderId(oid, 'REFUND', [], `${oid}-r1`).then((matched) => { finished = true; return matched; });
        await new Promise((r) => setTimeout(r, 1_000));
        expect(finished).toBe(false);
        release();
        await payment;

        expect(await refund).toBe(true);
        expect((await prisma.paymentException.findFirst({ where: { kind: 'REFUND', processId } }))?.severity).toBe('CRITICAL');
    });

    it('two concurrent reversals of one order queue on its lock and record one ledger row', async () => {
        const oid = orderId('twice');
        // A connection outside the app's pool holds the order's lock until both calls wait on it.
        const holder = new Client({ connectionString: process.env.DATABASE_URL });
        await holder.connect();
        try {
            await holder.query('BEGIN');
            await holder.query('SELECT pg_advisory_xact_lock($1::int, hashtext($2))', [ORDER_REVERSAL_ADVISORY_CLASS, oid]);
            const both = Promise.all([recordReversal(oid, 'REFUND'), recordReversal(oid, 'CHARGEBACK')]);
            let waiting = 0;
            for (let i = 0; i < 100 && waiting < 2; i++) {
                await holder.query('SELECT pg_stat_clear_snapshot()');
                const { rows } = await holder.query<{ n: number }>(
                    `SELECT count(*)::int AS n FROM pg_stat_activity
                     WHERE datname = current_database() AND pid <> pg_backend_pid()
                       AND wait_event_type = 'Lock' AND wait_event = 'advisory' AND query LIKE '%pg_advisory_xact_lock%'`,
                );
                waiting = rows[0].n;
                if (waiting < 2) await new Promise((r) => setTimeout(r, 50));
            }
            expect(waiting).toBe(2);
            await holder.query('COMMIT');
            await both;
        } finally {
            await holder.end();
        }
        expect(await prisma.orderReversal.count({ where: { shopifyOrderId: oid } })).toBe(1);
    });

    it('an unrefunded order still activates, on either path', async () => {
        const payFirst = await makeApplicant({ status: 'PENDING_PAYMENT', bgCleared: true });
        const { outcome } = await activateByProcessId(payFirst.processId, orderId('C1'), { appliesToYear: 2026 });
        expect(outcome).toBe('active');
        expect(await membershipStatusOf(payFirst.orgMembershipId)).toBe('ACTIVE');

        const checkLast = await makeApplicant({ status: 'PENDING_BG_CLEARANCE', paid: true, shopifyOrderId: orderId('C2') });
        await attest(revA, checkLast.reviewId, { result: 'APPROVE' });
        await attest(revB, checkLast.reviewId, { result: 'APPROVE' });
        expect((await processOf(checkLast.processId))?.status).toBe('ACTIVE');
        expect(await membershipStatusOf(checkLast.orgMembershipId)).toBe('ACTIVE');
    });

    it('a payment on a blocked application keeps its year through a board reset and clearance', async () => {
        const { processId, reviewId, orgMembershipId } = await makeApplicant({ status: 'BLOCKED' });

        expect((await activateByProcessId(processId, orderId('BlkYear'), { appliesToYear: 2026 })).outcome).toBe('paid_while_blocked');
        expect((await boardResetReview(processId, board, { reason: 'blocked before cutover' })).status).toBe('PENDING_BG_CLEARANCE');
        await attest(revA, reviewId, { result: 'APPROVE' });
        await attest(revB, reviewId, { result: 'APPROVE' });

        const proc = await processOf(processId);
        expect(proc?.status).toBe('ACTIVE');
        expect(proc?.appliesToYear).toBe(2026);
        expect(await membershipStatusOf(orgMembershipId)).toBe('ACTIVE');
    });
});
