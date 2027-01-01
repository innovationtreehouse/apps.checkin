/**
 * @jest-environment node
 */
/**
 * Every event that moves an application writes its track columns with its status, so
 * the generated `derivedStatus` agrees with the stored `status` once the event and the
 * settle it runs have finished. Each event runs through its own service function.
 */
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { roleRows } from '@/lib/dev/fixtureRoles';
import { snapshotBoardSettings } from '@/test-helpers/boardSettings';
import { systemActor } from '@/lib/auditActor';
import { householdYear } from '@/lib/membership/lifecycle';
import { TEST_MEMBERSHIP_YEAR } from '@/test-helpers/membershipYear';
import { startIntake, submitIntake } from '@/lib/membership/intake';
import { markCheckStarted } from '@/lib/membership/checkStarted';
import { markContractSigned } from '@/lib/membership/external';
import { attest, boardReopenWrongPersonClose, boardResetReview, dismissCheckStarted } from '@/lib/membership/review';
import { activate, certifyPaymentPlan } from '@/lib/membership/payment';
import { recordRefund } from '@/lib/membership/refund';
import { archiveApplication, closeHouseholdApplications, lockOpenApplications, unarchiveApplication } from '@/lib/membership/archive';
import { beginRenewal, createRenewalProcess } from '@/lib/membership/renewal';
import { archiveOpenKvas, createKva } from '@/lib/membership/keyVolunteerProcess';
import { closePersonAgreementOnLead } from '@/lib/membership/personAgreementTriggers';
import { deleteMembershipsWithDependents, deletePeopleWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';
import { applicationTracks } from '@/test-helpers/applicationTracks';
import { holdApplication } from '@/test-helpers/heldApplication';

jest.mock('@/lib/email', () => ({
    sendEmail: jest.fn().mockResolvedValue(true),
    runPaced: (tasks: Array<() => Promise<unknown>>) => Promise.all(tasks.map((t) => t())),
}));
jest.mock('@/lib/finance/reconcile/liveOrder', () => ({
    recordUnreportedReversal: jest.fn().mockResolvedValue(undefined),
    recordUnreportedReversalOnProcess: jest.fn().mockResolvedValue(undefined),
}));

const TAG = 'track-dual-writes-test';
const ACTOR = systemActor('system:membership-bg-settle');

let seq = 0;
let restoreBoardSettings: () => Promise<void> = async () => {};

/** A recheck window and a boundary a month out, so a check stamped today is current. */
async function setCheckPolicy() {
    const data = { bgRecheckMonths: 12, orgMembershipYearBoundary: new Date(Date.now() + 30 * 86400_000) };
    await prisma.boardSettings.upsert({ where: { id: 1 }, create: { id: 1, ...data }, update: data });
}

/** Someone in a household of their own. */
async function outsider(label: string, flags: { isBackgroundCheckReviewer?: boolean; isBoardMember?: boolean }) {
    const n = seq++;
    const p = await fixtureClient.person.create({
        data: { email: `${label}-${n}-${TAG}@example.com`, name: label, ...flags, roles: roleRows(flags), isHouseholdLead: true, household: { create: { name: `${label} ${n} ${TAG}` } } },
    });
    return p.id;
}

/** A household ready to apply: a lead, an address, an emergency contact and a membership row. */
async function family(status: 'NONE' | 'ACTIVE' = 'NONE') {
    const n = seq++;
    const household = await prisma.household.create({
        data: { name: `Family ${n} ${TAG}`, line1: '123 Test St', city: 'Austin', state: 'TX', postalCode: '78701' },
    });
    const lead = await fixtureClient.person.create({
        data: { email: `lead-${n}-${TAG}@example.com`, name: 'Lead Parent', isDeclaredAdult: true, isHouseholdLead: true, householdId: household.id },
    });
    const adult = await fixtureClient.person.create({
        data: { email: `adult-${n}-${TAG}@example.com`, name: 'Other Adult', isDeclaredAdult: true, householdId: household.id },
    });
    await prisma.emergencyContact.create({ data: { householdId: household.id, name: 'Out Of House', phone: '555-555-1212', phoneDigits: '5555551212', priority: 0 } });
    const membership = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: household.id, status } });
    return { householdId: household.id, orgMembershipId: membership.id, leadId: lead.id, adultId: adult.id };
}

/** A joining application submitted and waiting at the external step. */
async function submitted(leadId: number): Promise<number> {
    const app = await startIntake(leadId);
    await submitIntake(leadId);
    return app.id;
}

async function yearOf(processId: number): Promise<number> {
    return householdYear(await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: processId }, select: { id: true, kind: true, membershipYear: true } }));
}

/** The lead's own check review, opened by marking their check started. */
async function leadReview(leadId: number): Promise<number> {
    const review = await prisma.orgMembershipProcess.findFirstOrThrow({ where: { kind: 'PERSON_BG', subjectPersonId: leadId }, orderBy: { id: 'desc' } });
    return review.id;
}

const row = (id: number) => prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id } });

/** Each row's derived status is its stored one; returns the stored statuses in order. */
async function agreed(...ids: number[]): Promise<string[]> {
    const rows = await prisma.orgMembershipProcess.findMany({ where: { id: { in: ids } }, select: { id: true, status: true, derivedStatus: true } });
    for (const r of rows) expect({ id: r.id, derived: r.derivedStatus }).toEqual({ id: r.id, derived: r.status });
    return ids.map((id) => rows.find((r) => r.id === id)?.status ?? 'missing');
}

async function wipe() {
    const households = await prisma.household.findMany({ where: { name: { contains: TAG } }, select: { id: true } });
    const ids = households.map((h) => h.id);
    const people = (await prisma.person.findMany({ where: { email: { contains: TAG } }, select: { id: true } })).map((p) => p.id);
    const processes = { OR: [{ orgMembership: { householdId: { in: ids } } }, { requestedForHouseholdId: { in: ids } }, { subjectPersonId: { in: people } }] };
    const processIds = (await prisma.orgMembershipProcess.findMany({ where: processes, select: { id: true } })).map((p) => p.id);
    await prisma.backgroundCheckAttestation.deleteMany({ where: { processId: { in: processIds } } });
    await prisma.auditLog.deleteMany({ where: { tableName: 'OrgMembershipProcess', affectedEntityId: { in: processIds } } });
    await deleteProcessesWithDependents(fixtureClient, { where: { id: { in: processIds } } });
    await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: ids } });
    await prisma.emergencyContact.deleteMany({ where: { householdId: { in: ids } } });
    await deletePeopleWithDependents(fixtureClient, { id: { in: people } });
    await prisma.household.deleteMany({ where: { id: { in: ids } } });
}

beforeAll(async () => {
    restoreBoardSettings = await snapshotBoardSettings();
});
beforeEach(async () => {
    await wipe();
    await setCheckPolicy();
});
afterAll(async () => {
    await wipe();
    await restoreBoardSettings();
    await prisma.$disconnect();
});

describe('the track columns follow every status write', () => {
    it('a joining application through check start, signing, a rejection, its reset, clearance and payment', async () => {
        const board = await outsider('board', { isBoardMember: true });
        const first = await outsider('reviewer-a', { isBackgroundCheckReviewer: true });
        const second = await outsider('reviewer-b', { isBackgroundCheckReviewer: true });
        const { leadId } = await family();

        const app = (await startIntake(leadId)).id;
        expect(await agreed(app)).toEqual(['INTAKE']);
        await submitIntake(leadId);
        expect(await agreed(app)).toEqual(['PENDING_EXTERNAL_ACTION']);
        expect((await row(app)).submittedAt).not.toBeNull();

        await markCheckStarted(leadId, leadId);
        const review = await leadReview(leadId);
        expect(await agreed(app, review)).toEqual(['PENDING_EXTERNAL_ACTION', 'PENDING_BG_REVIEW']);
        expect((await row(app)).checkGate).toBe('UNDERWAY');

        await markContractSigned(app);
        expect(await agreed(app)).toEqual(['PENDING_PAYMENT']);

        await attest(first, review, { result: 'REJECT' });
        expect(await agreed(app, review)).toEqual(['PENDING_PAYMENT', 'BLOCKED']);
        expect((await row(app)).checkGate).toBe('UNDERWAY');

        await boardResetReview(review, board, { reason: 'read the wrong report' });
        expect(await agreed(app, review)).toEqual(['PENDING_PAYMENT', 'PENDING_BG_REVIEW']);
        expect((await row(review)).blockedAt).toBeNull();

        await attest(first, review, { result: 'APPROVE' });
        await attest(second, review, { result: 'APPROVE' });
        expect(await agreed(app, review)).toEqual(['PENDING_PAYMENT', 'ACTIVE']);
        expect((await row(app)).checkGate).toBe('CLEARED');

        await certifyPaymentPlan(app, board, { year: await yearOf(app) });
        expect(await agreed(app)).toEqual(['ACTIVE']);
    });

    it('a rejector changing to approve lifts the review and leaves the household', async () => {
        const reviewer = await outsider('reviewer', { isBackgroundCheckReviewer: true });
        const { leadId } = await family();
        const app = await submitted(leadId);
        await markCheckStarted(leadId, leadId);
        const review = await leadReview(leadId);

        await attest(reviewer, review, { result: 'REJECT' });
        expect(await agreed(app, review)).toEqual(['PENDING_EXTERNAL_ACTION', 'BLOCKED']);
        await attest(reviewer, review, { result: 'APPROVE' });
        expect(await agreed(app, review)).toEqual(['PENDING_EXTERNAL_ACTION', 'PENDING_BG_REVIEW']);
    });

    it('a payment while blocked keeps the application blocked', async () => {
        const reviewer = await outsider('reviewer', { isBackgroundCheckReviewer: true });
        const { leadId } = await family();
        const app = await submitted(leadId);
        await markCheckStarted(leadId, leadId);
        await markContractSigned(app);
        const review = await leadReview(leadId);
        await attest(reviewer, review, { result: 'REJECT' });
        await holdApplication(fixtureClient, app, [review]);

        await activate(app, { via: 'payment', shopifyOrderId: `${TAG}-blocked-${app}` });
        expect(await agreed(app)).toEqual(['BLOCKED']);
        expect((await row(app)).paidAt).not.toBeNull();
    });

    it('a refund returns a paid application to payment', async () => {
        const board = await outsider('board', { isBoardMember: true });
        const { leadId } = await family();
        const app = await submitted(leadId);
        await markCheckStarted(leadId, leadId);
        await markContractSigned(app);
        await certifyPaymentPlan(app, board, { year: await yearOf(app) });
        expect(await agreed(app)).toEqual(['PENDING_BG_CLEARANCE']);

        await recordRefund(app, board, 'refunded in the store');
        expect(await agreed(app)).toEqual(['PENDING_PAYMENT']);
    });

    it("the Board's close and reopen", async () => {
        const board = await outsider('board', { isBoardMember: true });
        const { leadId } = await family();
        const app = await submitted(leadId);

        await archiveApplication(app, board);
        expect(await agreed(app)).toEqual(['ARCHIVED']);
        expect((await row(app)).archivedReason).toBe('BOARD');

        await unarchiveApplication(app, board);
        expect(await agreed(app)).toEqual(['PENDING_EXTERNAL_ACTION']);
        expect((await row(app)).archivedAt).toBeNull();
    });

    it('a denial closes the unpaid application', async () => {
        const { leadId, orgMembershipId } = await family();
        const app = await submitted(leadId);

        await prisma.$transaction(async (tx) => {
            const open = await lockOpenApplications(tx, orgMembershipId);
            await closeHouseholdApplications(tx, open, ACTOR, 'deny');
        });
        expect(await agreed(app)).toEqual(['ARCHIVED']);
        expect((await row(app)).archivedReason).toBe('DENIAL');
    });

    it('a check start dismissed as a mistake closes its review', async () => {
        const reviewer = await outsider('reviewer', { isBackgroundCheckReviewer: true });
        const { leadId } = await family();
        const app = await submitted(leadId);
        await markCheckStarted(leadId, leadId);
        const review = await leadReview(leadId);

        await dismissCheckStarted(review, reviewer, 'marked by mistake');
        expect(await agreed(app, review)).toEqual(['PENDING_EXTERNAL_ACTION', 'ARCHIVED']);
        expect((await row(review)).archivedReason).toBe('REVIEW_CLOSED');
        expect((await row(app)).checkGate).toBe('NOT_STARTED');
    });

    it("the Board's wrong-person close and its reopen", async () => {
        const board = await outsider('board', { isBoardMember: true });
        const { leadId } = await family();
        const app = await submitted(leadId);
        await markCheckStarted(leadId, leadId);
        const review = await leadReview(leadId);

        await boardResetReview(review, board, { reason: 'not this person', closeAsWrongPerson: true });
        expect(await agreed(app, review)).toEqual(['PENDING_EXTERNAL_ACTION', 'ARCHIVED']);
        expect((await row(review)).archivedReason).toBe('WRONG_PERSON');

        await boardReopenWrongPersonClose(review, board, 'it was this person after all');
        expect(await agreed(app, review)).toEqual(['PENDING_EXTERNAL_ACTION', 'PENDING_BG_REVIEW']);
        expect((await row(review)).archivedAt).toBeNull();
    });

    it('a renewal opened and confirmed', async () => {
        const { leadId, orgMembershipId } = await family('ACTIVE');
        const renewal = await createRenewalProcess(orgMembershipId, new Date().getUTCFullYear() + 1);
        expect(renewal).not.toBeNull();
        expect(await agreed(renewal!.id)).toEqual(['PENDING_RENEWAL']);

        await beginRenewal(renewal!.id, leadId);
        expect(await agreed(renewal!.id)).toEqual(['PENDING_EXTERNAL_ACTION']);
    });

    it('agreement rows closed unsigned', async () => {
        const { adultId } = await family();
        const kva = await prisma.$transaction((tx) => createKva(tx, adultId, 1, ACTOR));
        expect(await agreed(kva.id)).toEqual(['PENDING_EXTERNAL_ACTION']);
        await prisma.$transaction((tx) => archiveOpenKvas(tx, { subjectPersonId: adultId }, ACTOR, 'role removed', 'RECALL'));
        expect(await agreed(kva.id)).toEqual(['ARCHIVED']);

        const own = await fixtureClient.orgMembershipProcess.create({ data: { kind: 'PERSON_AGREEMENT', subjectPersonId: adultId, ...applicationTracks('PERSON_AGREEMENT', 'PENDING_EXTERNAL_ACTION'), membershipYear: TEST_MEMBERSHIP_YEAR } });
        await prisma.$transaction((tx) => closePersonAgreementOnLead(tx, adultId));
        expect(await agreed(own.id)).toEqual(['ARCHIVED']);
        expect((await row(own.id)).archivedReason).toBeNull();
    });
});
