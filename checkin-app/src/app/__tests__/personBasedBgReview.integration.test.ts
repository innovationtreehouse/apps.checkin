/**
 * @jest-environment node
 */
/**
 * Person-based background-check review against a real database: a check review a
 * household asked for names nobody until its first decision, approve or reject,
 * names the person; every outcome settles the households it touches; the household
 * application is never reviewed itself.
 */
import type { OrgMembershipProcessStatus } from '@/generated/prisma/client';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { roleRows } from '@/lib/dev/fixtureRoles';
import type { MirrorFlags } from '@/lib/roles';
import { advanceExternalIfComplete } from '@/lib/membership/external';
import { attest, boardReopenWrongPersonClose, boardResetReview, eligibleReviewProcessIds, ownRejectedProcessIds, undoOwnApproval } from '@/lib/membership/review';
import { activate } from '@/lib/membership/payment';
import { archiveApplication, closeHouseholdApplications, lockOpenApplications, unarchiveApplication } from '@/lib/membership/archive';
import { releaseDepartedRejection, settleApplicationsAwaitingCheck, settleHouseholdBg } from '@/lib/membership/settleHouseholdBg';
import { householdCheckStandings } from '@/lib/membership/checkStanding';
import { notifyBoardCheckRejected, notifyBoardPaidReject } from '@/lib/membership/boardAlerts';
import { withdrawOutbox } from '@/lib/emailOutbox';
import { snapshotBoardSettings } from '@/test-helpers/boardSettings';
import { personActor } from '@/lib/auditActor';

import { testMembershipYear } from '@/test-helpers/membershipYear';
import { deleteMembershipsWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';
import { applicationTracks } from '@/test-helpers/applicationTracks';
import { holdApplication } from '@/test-helpers/heldApplication';
jest.mock('@/lib/email', () => ({ runPaced: (tasks: Array<() => Promise<unknown>>) => Promise.all(tasks.map((t) => t())), sendEmail: jest.fn().mockResolvedValue(true) }));
jest.mock('@/lib/finance/reconcile/liveOrder', () => ({
    recordUnreportedReversal: jest.fn().mockResolvedValue(undefined),
    recordUnreportedReversalOnProcess: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('@/lib/membership/boardAlerts', () => ({ notifyBoardPaidReject: jest.fn().mockResolvedValue([]), notifyBoardCheckRejected: jest.fn().mockResolvedValue([-41]), enqueueBoardPaymentException: jest.fn().mockResolvedValue([]) }));
jest.mock('@/lib/emailOutbox', () => ({ ...jest.requireActual('@/lib/emailOutbox'), withdrawOutbox: jest.fn() }));

const TAG = 'person-based-bg-review-test';
// A boundary a month ahead puts today inside the next year's renewal window.
const BOUNDARY = new Date(Date.now() + 30 * 86400_000);
const FIXTURE_YEAR = testMembershipYear(BOUNDARY);
let seq = 0;
let restoreBoardSettings: () => Promise<void> = async () => {};
let revA: number, revB: number, revC: number, board: number;

async function staff(label: string, role: 'isBackgroundCheckReviewer' | 'isBoardMember') {
    const household = await prisma.household.create({ data: { name: `${TAG} ${label} HH` } });
    const flag: MirrorFlags = { [role]: true };
    const p = await fixtureClient.person.create({ data: { name: label, email: `${label}-${TAG}@example.com`, isHouseholdLead: true, householdId: household.id, ...flag, roles: roleRows(flag) } });
    return p.id;
}

/** A household with two leads and one other adult, a membership, and an application at `status`. */
async function family(status: OrgMembershipProcessStatus = 'PENDING_EXTERNAL_ACTION', opts: { consent?: boolean; signed?: boolean; paid?: boolean; kind?: 'INITIAL' | 'RENEWAL'; leadCheck?: Date | null; membership?: 'NONE' | 'ACTIVE' } = {}) {
    const n = seq++;
    const household = await prisma.household.create({ data: { name: `${TAG} family ${n}` } });
    const lead = await fixtureClient.person.create({ data: { name: `Lead ${n}`, email: `lead-${n}-${TAG}@example.com`, householdId: household.id, isHouseholdLead: true, lastBackgroundCheck: opts.leadCheck ?? null } });
    const lead2 = await fixtureClient.person.create({ data: { name: `Lead2 ${n}`, email: `lead2-${n}-${TAG}@example.com`, householdId: household.id, isHouseholdLead: true } });
    const adult = await fixtureClient.person.create({ data: { name: `Adult ${n}`, email: `adult-${n}-${TAG}@example.com`, householdId: household.id } });
    const membership = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: household.id, status: opts.membership ?? 'NONE' } });
    const app = await fixtureClient.orgMembershipProcess.create({
        data: {
            orgMembershipId: membership.id,
            kind: opts.kind ?? 'INITIAL',
            membershipYear: FIXTURE_YEAR,
            ...applicationTracks(opts.kind ?? 'INITIAL', status),
            contractSignedAt: opts.signed === false ? null : new Date(),
            bgConsentAt: opts.consent ? new Date() : null,
            paidAt: opts.paid ? new Date() : null,
        },
    });
    return { householdId: household.id, leadId: lead.id, lead2Id: lead2.id, adultId: adult.id, orgMembershipId: membership.id, appId: app.id };
}

/** A check review of `personId`, as the sweep or the Board's submit opens one. */
async function ownReview(personId: number, status: OrgMembershipProcessStatus = 'PENDING_BG_REVIEW') {
    return (await fixtureClient.orgMembershipProcess.create({ data: { kind: 'PERSON_BG', subjectPersonId: personId, ...applicationTracks('PERSON_BG', status), bgConsentAt: new Date() } })).id;
}

const row = (id: number) => prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id } });
const requested = (householdId: number) => prisma.orgMembershipProcess.findMany({ where: { kind: 'PERSON_BG', requestedForHouseholdId: householdId }, orderBy: { id: 'asc' } });
const audits = (id: number) => prisma.auditLog.findMany({ where: { tableName: 'OrgMembershipProcess', affectedEntityId: id }, orderBy: { id: 'asc' } });
const standingOf = async (householdId: number, personId: number) =>
    (await householdCheckStandings(prisma, householdId, null)).members.find((m) => m.personId === personId)?.standing;

/** A check review the family's household asked for, naming nobody yet; the application advances on it. */
async function unnamedReview(f: Awaited<ReturnType<typeof family>>) {
    const review = await fixtureClient.orgMembershipProcess.create({ data: { kind: 'PERSON_BG', ...applicationTracks('PERSON_BG', 'PENDING_BG_REVIEW'), requestedForHouseholdId: f.householdId, bgConsentAt: new Date() } });
    await advanceExternalIfComplete(f.appId);
    return review.id;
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
    await prisma.auditLog.deleteMany({ where: { OR: [{ tableName: 'OrgMembershipProcess', affectedEntityId: { in: processIds } }, { tableName: 'OrgMembership', affectedEntityId: { in: memberships.map((m) => m.id) } }, { actorId: { in: personIds } }] } });
    await prisma.paymentException.deleteMany({ where: { processId: { in: processIds } } });
    await deleteProcessesWithDependents(fixtureClient, { where: { id: { in: processIds } } });
    await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: ids } });
    await prisma.person.deleteMany({ where: { id: { in: personIds } } });
    await prisma.household.deleteMany({ where: { id: { in: ids } } });
}

beforeAll(async () => {
    restoreBoardSettings = await snapshotBoardSettings();
    const data = { bgRecheckMonths: 29, orgMembershipYearBoundary: BOUNDARY };
    await prisma.boardSettings.upsert({ where: { id: 1 }, create: { id: 1, ...data }, update: data });
    await wipe();
    revA = await staff('RevA', 'isBackgroundCheckReviewer');
    revB = await staff('RevB', 'isBackgroundCheckReviewer');
    revC = await staff('RevC', 'isBackgroundCheckReviewer');
    board = await staff('Board', 'isBoardMember');
});

afterAll(async () => {
    await wipe();
    await restoreBoardSettings();
    await prisma.$disconnect();
});

beforeEach(() => {
    jest.mocked(notifyBoardPaidReject).mockClear();
    jest.mocked(notifyBoardCheckRejected).mockClear();
    jest.mocked(withdrawOutbox).mockClear();
});

describe('a check review the household asked for, naming nobody yet', () => {
    it('moves the application on to payment, and settle opens no second one', async () => {
        const f = await family();
        const reviewId = await unnamedReview(f);
        await settleHouseholdBg(f.householdId);
        const reviews = await requested(f.householdId);
        expect(reviews).toHaveLength(1);
        expect(reviews[0]).toMatchObject({ id: reviewId, subjectPersonId: null, status: 'PENDING_BG_REVIEW', requestedForHouseholdId: f.householdId });
        const app = await row(f.appId);
        expect(app.status).toBe('PENDING_PAYMENT');
        expect(app.bgClearedAt).toBeNull();
    });

    it('lists the review for reviewers outside the household and never the household application', async () => {
        const f = await family();
        const reviewId = await unnamedReview(f);
        const queue = await eligibleReviewProcessIds(revA);
        expect(queue).toContain(reviewId);
        expect(queue).not.toContain(f.appId);
        await prisma.person.update({ where: { id: f.leadId }, data: { isBackgroundCheckReviewer: true, roles: roleRows({ isBackgroundCheckReviewer: true }) } });
        expect(await eligibleReviewProcessIds(f.leadId)).not.toContain(reviewId);
    });

    it('refuses a decision on the household application itself', async () => {
        const f = await family('PENDING_PAYMENT', { consent: true });
        await expect(attest(revA, f.appId, { result: 'APPROVE', subjectPersonIds: [f.leadId] })).rejects.toMatchObject({ code: 'wrong_phase' });
    });
});

describe('the first decision names the person', () => {
    it('refuses an approval or a rejection that names nobody, or someone who is not a lead', async () => {
        const f = await family();
        const reviewId = await unnamedReview(f);
        await expect(attest(revA, reviewId, { result: 'APPROVE' })).rejects.toMatchObject({ code: 'invalid_subject' });
        await expect(attest(revA, reviewId, { result: 'REJECT', note: 'concerning' })).rejects.toMatchObject({ code: 'invalid_subject' });
        await expect(attest(revA, reviewId, { result: 'APPROVE', subjectPersonIds: [f.adultId] })).rejects.toMatchObject({ code: 'invalid_subject' });
        // A subject-less rejection is never recorded.
        expect(await prisma.backgroundCheckAttestation.count({ where: { processId: reviewId } })).toBe(0);
        expect((await row(reviewId)).subjectPersonId).toBeNull();
    });

    it('names the lead on the first approval, and the second approval clears that lead and the household', async () => {
        const f = await family();
        const reviewId = await unnamedReview(f);
        await attest(revA, reviewId, { result: 'APPROVE', subjectPersonIds: [f.leadId] });
        expect((await row(reviewId)).subjectPersonId).toBe(f.leadId);
        expect((await audits(reviewId)).some((a) => (a.newData as { action?: string } | null)?.action === 'subject named')).toBe(true);

        await expect(attest(revB, reviewId, { result: 'APPROVE', subjectPersonIds: [f.lead2Id] })).rejects.toMatchObject({ code: 'invalid_subject' });
        await attest(revB, reviewId, { result: 'APPROVE', subjectPersonIds: [f.leadId] });
        expect((await row(reviewId)).status).toBe('ACTIVE');
        expect((await prisma.person.findUniqueOrThrow({ where: { id: f.leadId } })).lastBackgroundCheck).not.toBeNull();
        expect((await prisma.person.findUniqueOrThrow({ where: { id: f.lead2Id } })).lastBackgroundCheck).toBeNull();
        const app = await row(f.appId);
        expect(app.status).toBe('PENDING_PAYMENT');
        expect(app.bgClearedAt).not.toBeNull();
    });

    it("names the lead on a first rejection, blocks the review, and leaves the household's paid application waiting", async () => {
        const f = await family('PENDING_EXTERNAL_ACTION');
        const reviewId = await unnamedReview(f);
        await activate(f.appId, { via: 'manual', actorId: board });
        expect((await row(f.appId)).status).toBe('PENDING_BG_CLEARANCE');

        await attest(revA, reviewId, { result: 'REJECT', note: 'concerning', subjectPersonIds: [f.lead2Id] });
        const review = await row(reviewId);
        expect(review).toMatchObject({ status: 'BLOCKED', subjectPersonId: f.lead2Id });
        const rejection = await prisma.backgroundCheckAttestation.findFirstOrThrow({ where: { processId: reviewId } });
        expect(rejection).toMatchObject({ result: 'REJECT', subjectPersonId: f.lead2Id });
        expect((await row(f.appId)).status).toBe('PENDING_BG_CLEARANCE');
        expect(notifyBoardCheckRejected).toHaveBeenCalledWith(expect.anything(), reviewId, 'waiting');
        expect(notifyBoardPaidReject).not.toHaveBeenCalled();
        expect(withdrawOutbox).not.toHaveBeenCalled();
    });

    it("closes the named person's own empty review in favour of this one", async () => {
        const f = await family();
        const reviewId = await unnamedReview(f);
        // The sweep opens the lead's own review after the household's.
        const own = await ownReview(f.leadId);
        await attest(revA, reviewId, { result: 'APPROVE', subjectPersonIds: [f.leadId] });
        expect((await row(own)).status).toBe('ARCHIVED');
        expect((await audits(own)).at(-1)?.newData).toMatchObject({ action: 'replaced by a check review', replacedByReviewId: reviewId });
    });

    it('refuses naming a person whose own review has a decision, is blocked, or was sent back (gap 2)', async () => {
        for (const prepare of ['decided', 'blocked', 'sentBack'] as const) {
            const f = await family();
            const reviewId = await unnamedReview(f);
            const own = await ownReview(f.leadId, prepare === 'blocked' ? 'BLOCKED' : 'PENDING_BG_REVIEW');
            if (prepare === 'decided') await attest(revC, own, { result: 'APPROVE' });
            if (prepare === 'sentBack') {
                await attest(revC, own, { result: 'REJECT', note: 'concerning' });
                await boardResetReview(own, board, { reason: 'recheck' });
            }
            await expect(attest(revA, reviewId, { result: 'APPROVE', subjectPersonIds: [f.leadId] })).rejects.toMatchObject({ code: 'invalid_subject' });
            expect((await row(own)).status).not.toBe('ARCHIVED');
            expect((await row(reviewId)).subjectPersonId).toBeNull();
        }
    });
});

describe("a lead's own review and an unnamed review", () => {
    it("opens no unnamed review while the lead's own review is under way, and clears when that review does", async () => {
        const f = await family('PENDING_EXTERNAL_ACTION', { consent: true });
        const own = await ownReview(f.leadId);
        await attest(revC, own, { result: 'APPROVE' });
        await settleHouseholdBg(f.householdId);
        await advanceExternalIfComplete(f.appId);
        expect(await requested(f.householdId)).toHaveLength(0);
        expect((await row(f.appId)).status).toBe('PENDING_PAYMENT');

        await attest(revA, own, { result: 'APPROVE' });
        expect((await row(own)).status).toBe('ACTIVE');
        expect((await row(f.appId)).bgClearedAt).not.toBeNull();
    });

    it("closes an unnamed review once the lead's own review clears the household", async () => {
        const f = await family();
        const reviewId = await unnamedReview(f);
        const own = await ownReview(f.leadId);
        await attest(revC, own, { result: 'APPROVE' });
        await attest(revA, own, { result: 'APPROVE' });
        expect((await row(reviewId)).status).toBe('ARCHIVED');
        expect((await row(f.appId)).bgClearedAt).not.toBeNull();
    });

    it('refuses closing an unnamed review that still carries a rejection a wrong-person reset left', async () => {
        const f = await family();
        const reviewId = await unnamedReview(f);
        await attest(revA, reviewId, { result: 'REJECT', note: 'concerning', subjectPersonIds: [f.leadId] });
        await boardResetReview(reviewId, board, { reason: 'the other parent', wrongPerson: true });
        await expect(archiveApplication(reviewId, board)).rejects.toMatchObject({ code: 'wrong_phase' });
        expect((await row(reviewId)).status).toBe('PENDING_BG_REVIEW');
    });
});

describe('ruling D: the Volunteer Family tick', () => {
    it('writes Volunteer Family on the requested household at once, on a rejection too, audited, never stored on the review', async () => {
        const f = await family();
        const reviewId = await unnamedReview(f);
        await attest(revA, reviewId, { result: 'REJECT', note: 'concerning', isMarkedVolunteerFamily: true, subjectPersonIds: [f.leadId] });
        expect((await prisma.orgMembership.findUniqueOrThrow({ where: { id: f.orgMembershipId } })).isVolunteerFamily).toBe(true);
        const audit = await prisma.auditLog.findFirstOrThrow({ where: { tableName: 'OrgMembership', affectedEntityId: f.orgMembershipId } });
        expect(audit).toMatchObject({ actorId: revA, newData: expect.objectContaining({ isVolunteerFamily: true }) });
        expect((await prisma.backgroundCheckAttestation.findFirstOrThrow({ where: { processId: reviewId } })).isMarkedVolunteerFamily).toBe(false);
    });

    it('lands a rejection with the tick on a denied household and leaves its mark unchanged', async () => {
        const f = await family();
        const reviewId = await unnamedReview(f);
        await fixtureClient.orgMembership.update({ where: { id: f.orgMembershipId }, data: { status: 'DENIED' } });
        await attest(revA, reviewId, { result: 'REJECT', note: 'concerning', isMarkedVolunteerFamily: true, subjectPersonIds: [f.leadId] });
        expect((await row(reviewId)).status).toBe('BLOCKED');
        expect((await prisma.orgMembership.findUniqueOrThrow({ where: { id: f.orgMembershipId } })).isVolunteerFamily).toBe(false);
    });

    it('refuses the tick on a review no household asked for', async () => {
        const f = await family();
        const own = await ownReview(f.adultId);
        await expect(attest(revA, own, { result: 'APPROVE', isMarkedVolunteerFamily: true })).rejects.toMatchObject({ code: 'invalid_input' });
        expect(await prisma.backgroundCheckAttestation.count({ where: { processId: own } })).toBe(0);
    });
});

describe('rulings A and B: who stays disputed', () => {
    it('A: a rejection changed to approve stays disputed through an undo until two new approvals', async () => {
        const f = await family();
        const reviewId = await unnamedReview(f);
        await attest(revA, reviewId, { result: 'REJECT', note: 'concerning', subjectPersonIds: [f.leadId] });
        await attest(revA, reviewId, { result: 'APPROVE' });
        expect((await row(reviewId)).status).toBe('PENDING_BG_REVIEW');
        expect(await standingOf(f.householdId, f.leadId)).toBe('DISPUTED');
        const app = await row(f.appId);
        expect(app.status).toBe('PENDING_PAYMENT');
        expect(app.bgClearedAt).toBeNull();

        await undoOwnApproval(revA, reviewId, 'second thoughts');
        expect(await standingOf(f.householdId, f.leadId)).toBe('DISPUTED');
        await attest(revB, reviewId, { result: 'APPROVE' });
        await attest(revC, reviewId, { result: 'APPROVE' });
        expect((await row(reviewId)).status).toBe('ACTIVE');
        expect((await row(f.appId)).bgClearedAt).not.toBeNull();
    });

    it('B: a Board reset of a rejection disputes; a reset of a review in progress is a plain start-over', async () => {
        const f = await family();
        const reviewId = await unnamedReview(f);
        await attest(revA, reviewId, { result: 'REJECT', note: 'concerning', subjectPersonIds: [f.leadId] });
        await boardResetReview(reviewId, board, { reason: 'recheck' });
        expect((await row(reviewId)).subjectPersonId).toBe(f.leadId);
        expect(await standingOf(f.householdId, f.leadId)).toBe('DISPUTED');

        const g = await family();
        const other = await unnamedReview(g);
        await attest(revA, other, { result: 'APPROVE', subjectPersonIds: [g.leadId] });
        await boardResetReview(other, board, { reason: 'misclick' });
        expect((await row(other)).subjectPersonId).toBe(g.leadId);
        expect(await standingOf(g.householdId, g.leadId)).toBe('PENDING');
    });
});

describe('gap 1: only the wrong-person reset clears the person', () => {
    it('clears the subject with an audit row carrying the reason and subjectPersonId: null', async () => {
        const f = await family();
        const reviewId = await unnamedReview(f);
        await attest(revA, reviewId, { result: 'APPROVE', subjectPersonIds: [f.leadId] });
        await boardResetReview(reviewId, board, { reason: 'report is the other parent', wrongPerson: true });
        expect((await row(reviewId)).subjectPersonId).toBeNull();
        expect((await audits(reviewId)).at(-1)).toMatchObject({
            oldData: expect.objectContaining({ subjectPersonId: f.leadId }),
            newData: expect.objectContaining({ action: 'board reset', reason: 'report is the other parent', subjectPersonId: null }),
        });
        await attest(revB, reviewId, { result: 'APPROVE', subjectPersonIds: [f.lead2Id] });
        expect((await row(reviewId)).subjectPersonId).toBe(f.lead2Id);
    });

    it('refuses the wrong-person reset on a review no household asked for', async () => {
        const f = await family();
        const own = await ownReview(f.adultId);
        await expect(boardResetReview(own, board, { reason: 'x', wrongPerson: true })).rejects.toMatchObject({ code: 'invalid_input' });
        expect((await row(own)).subjectPersonId).toBe(f.adultId);
    });

    it('keeps the earlier rejection when the cleared person is named again, and starts fresh for someone else (#3201 note)', async () => {
        const f = await family();
        const reviewId = await unnamedReview(f);
        await attest(revA, reviewId, { result: 'REJECT', note: 'concerning', subjectPersonIds: [f.leadId] });
        await boardResetReview(reviewId, board, { reason: 'maybe the wrong report', wrongPerson: true });
        await attest(revB, reviewId, { result: 'APPROVE', subjectPersonIds: [f.leadId] });
        expect(await standingOf(f.householdId, f.leadId)).toBe('DISPUTED');

        const g = await family();
        const other = await unnamedReview(g);
        await attest(revA, other, { result: 'REJECT', note: 'concerning', subjectPersonIds: [g.leadId] });
        await boardResetReview(other, board, { reason: 'the other parent', wrongPerson: true });
        await attest(revB, other, { result: 'APPROVE', subjectPersonIds: [g.lead2Id] });
        expect(await standingOf(g.householdId, g.lead2Id)).toBe('PENDING');
    });
});

describe('gap 2: a sent-back review is never closed', () => {
    it('refuses closing a review whose rejection was sent back', async () => {
        const f = await family();
        const own = await ownReview(f.adultId);
        await attest(revA, own, { result: 'REJECT', note: 'concerning' });
        await boardResetReview(own, board, { reason: 'recheck' });
        await expect(archiveApplication(own, board)).rejects.toMatchObject({ code: 'wrong_phase' });
        expect((await row(own)).status).toBe('PENDING_BG_REVIEW');
    });
});

describe('B27: the Board closes a review opened for the wrong person, and may reopen it', () => {
    const close = (id: number, actor = board, reason = 'the report is another person') => boardResetReview(id, actor, { reason, closeAsWrongPerson: true });
    const reopen = (id: number, actor = board, reason = 'it was them after all') => boardReopenWrongPersonClose(id, actor, reason);

    /** A family whose application is already held by the other adult's rejected review. */
    async function blockedFamily() {
        const f = await family();
        const own = await ownReview(f.adultId);
        await attest(revA, own, { result: 'REJECT', note: 'concerning' });
        await holdApplication(fixtureClient, f.appId, [own]);
        return { f, own };
    }

    it('closes a blocked review: ARCHIVED, rejection kept, one audit row, the person no longer disputed and the application resumed', async () => {
        const { f, own } = await blockedFamily();
        const before = (await audits(own)).length;
        await close(own);
        expect(await row(own)).toMatchObject({ status: 'ARCHIVED', archivedFromStatus: 'BLOCKED', subjectPersonId: f.adultId });
        expect(await prisma.backgroundCheckAttestation.findMany({ where: { processId: own } })).toEqual([expect.objectContaining({ result: 'REJECT', note: 'concerning' })]);
        const rows = await audits(own);
        expect(rows).toHaveLength(before + 1);
        expect(rows.at(-1)).toMatchObject({ actorId: board, oldData: { status: 'BLOCKED' }, newData: { status: 'ARCHIVED', action: 'closed: opened for the wrong person', reason: 'the report is another person' } });
        expect(await standingOf(f.householdId, f.adultId)).toBe('NONE');
        expect((await row(f.appId)).status).toBe('PENDING_EXTERNAL_ACTION');
    });

    it('closes a review sent back after a rejection', async () => {
        const { f, own } = await blockedFamily();
        await boardResetReview(own, board, { reason: 'recheck' });
        expect(await standingOf(f.householdId, f.adultId)).toBe('DISPUTED');
        await close(own);
        expect(await row(own)).toMatchObject({ status: 'ARCHIVED', archivedFromStatus: 'PENDING_BG_REVIEW' });
        expect(await standingOf(f.householdId, f.adultId)).toBe('NONE');
    });

    it('closes an unnamed review still holding a rejection, so the household no longer waits on it', async () => {
        const f = await family();
        const reviewId = await unnamedReview(f);
        await attest(revA, reviewId, { result: 'REJECT', note: 'concerning', subjectPersonIds: [f.leadId] });
        await boardResetReview(reviewId, board, { reason: 'not this lead', wrongPerson: true });
        expect((await householdCheckStandings(prisma, f.householdId, null)).awaitingNaming).toBe(true);
        await close(reviewId);
        expect(await row(reviewId)).toMatchObject({ status: 'ARCHIVED', subjectPersonId: null });
        expect((await requested(f.householdId)).filter((r) => r.status === 'PENDING_BG_REVIEW')).toHaveLength(0);
        expect((await row(f.appId)).status).not.toBe('BLOCKED');
    });

    it('requires a reason, and refuses an actor in the household and a denied household', async () => {
        const { f, own } = await blockedFamily();
        await expect(close(own, board, '  ')).rejects.toMatchObject({ code: 'invalid_input' });
        await prisma.person.update({ where: { id: f.lead2Id }, data: { isBoardMember: true, roles: roleRows({ isBoardMember: true }) } });
        await expect(close(own, f.lead2Id)).rejects.toMatchObject({ code: 'same_household_applicant' });
        await fixtureClient.orgMembership.update({ where: { id: f.orgMembershipId }, data: { status: 'DENIED' } });
        await expect(close(own)).rejects.toMatchObject({ code: 'wrong_phase' });
        expect((await row(own)).status).toBe('BLOCKED');
    });

    it('a new mark after the close opens a fresh review that needs two approvals', async () => {
        const { f, own } = await blockedFamily();
        await close(own);
        const fresh = await ownReview(f.adultId);
        await attest(revA, fresh, { result: 'APPROVE' });
        expect((await row(fresh)).status).toBe('PENDING_BG_REVIEW');
        expect(await standingOf(f.householdId, f.adultId)).toBe('PENDING');
        await attest(revB, fresh, { result: 'APPROVE' });
        expect((await row(fresh)).status).toBe('ACTIVE');
    });

    it('reopens with a reason: back to BLOCKED, the rejection counting and the application left where it is', async () => {
        const { f, own } = await blockedFamily();
        await close(own);
        await expect(reopen(own, board, ' ')).rejects.toMatchObject({ code: 'invalid_input' });
        await reopen(own);
        expect(await row(own)).toMatchObject({ status: 'BLOCKED', archivedFromStatus: null });
        expect((await audits(own)).at(-1)).toMatchObject({ actorId: board, newData: expect.objectContaining({ status: 'BLOCKED', action: 'reopened: closed as opened for the wrong person', reason: 'it was them after all' }) });
        expect(await standingOf(f.householdId, f.adultId)).toBe('DISPUTED');
        expect((await row(f.appId)).status).toBe('PENDING_EXTERNAL_ACTION');
    });

    it('reopen refuses an actor in the household', async () => {
        const { f, own } = await blockedFamily();
        await close(own);
        await prisma.person.update({ where: { id: f.lead2Id }, data: { isBoardMember: true, roles: roleRows({ isBoardMember: true }) } });
        await expect(reopen(own, f.lead2Id)).rejects.toMatchObject({ code: 'same_household_applicant' });
    });

    it('reopens only a wrong-person close, and the plain Reopen refuses one', async () => {
        const f = await family();
        const mistaken = await ownReview(f.adultId);
        await archiveApplication(mistaken, board);
        await expect(reopen(mistaken)).rejects.toMatchObject({ code: 'wrong_phase' });

        const g = await family();
        const own = await ownReview(g.adultId);
        await attest(revA, own, { result: 'REJECT', note: 'concerning' });
        await close(own);
        await expect(unarchiveApplication(own, board)).rejects.toMatchObject({ code: 'wrong_phase' });
        expect((await row(own)).status).toBe('ARCHIVED');
    });

    it('the daily sweep does not re-block after a close', async () => {
        const { f, own } = await blockedFamily();
        await close(own);
        await settleApplicationsAwaitingCheck();
        expect((await row(f.appId)).status).toBe('PENDING_EXTERNAL_ACTION');
        expect((await row(own)).status).toBe('ARCHIVED');
    });

    it('refuses to reopen once another review has been opened for the person, as the sweep opens one, even one closed since', async () => {
        const { f, own } = await blockedFamily();
        await close(own);
        const fresh = await ownReview(f.adultId);
        await expect(reopen(own)).rejects.toMatchObject({ code: 'wrong_phase' });
        await fixtureClient.orgMembershipProcess.update({ where: { id: fresh }, data: { ...applicationTracks('PERSON_BG', 'ARCHIVED'), archivedFromStatus: 'PENDING_BG_REVIEW' } });
        await expect(reopen(own)).rejects.toMatchObject({ code: 'wrong_phase' });
        expect((await row(own)).status).toBe('ARCHIVED');
    });

    it('refuses to reopen once the person has cleared since the close', async () => {
        const { f, own } = await blockedFamily();
        await close(own);
        await fixtureClient.person.update({ where: { id: f.adultId }, data: { lastBackgroundCheck: new Date() } });
        await expect(reopen(own)).rejects.toMatchObject({ code: 'wrong_phase' });
    });

    it("refuses to reopen after an evening clearance dated the org's day of the close", async () => {
        const { f, own } = await blockedFamily();
        // Date faked only (timers real) so Prisma's pg pool keeps working.
        jest.useFakeTimers({
            doNotFake: [
                'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
                'setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask',
                'requestAnimationFrame', 'cancelAnimationFrame', 'hrtime', 'performance',
            ],
            now: new Date('2026-12-23T01:30:00.000Z'), // 19:30 on 22 December in Chicago
        });
        try {
            await close(own);
            await fixtureClient.person.update({ where: { id: f.adultId }, data: { lastBackgroundCheck: new Date('2026-12-22T00:00:00.000Z') } });
            await expect(reopen(own)).rejects.toMatchObject({ code: 'wrong_phase', message: expect.stringMatching(/has cleared since/) });
        } finally {
            jest.useRealTimers();
        }
    });

    it('refuses to reopen an unnamed review once the household has a newer review, or a lead has cleared', async () => {
        const f = await family();
        const reviewId = await unnamedReview(f);
        await attest(revA, reviewId, { result: 'REJECT', note: 'concerning', subjectPersonIds: [f.leadId] });
        await boardResetReview(reviewId, board, { reason: 'not this lead', wrongPerson: true });
        await close(reviewId);
        // The model's trace: a named review for a lead of the same household after the close.
        const named = await ownReview(f.lead2Id);
        await expect(reopen(reviewId)).rejects.toMatchObject({ code: 'wrong_phase' });
        await fixtureClient.orgMembershipProcess.update({ where: { id: named }, data: { ...applicationTracks('PERSON_BG', 'ARCHIVED'), archivedFromStatus: 'PENDING_BG_REVIEW' } });
        await expect(reopen(reviewId)).rejects.toMatchObject({ code: 'wrong_phase' });

        const g = await family();
        const other = await unnamedReview(g);
        await attest(revA, other, { result: 'REJECT', note: 'concerning', subjectPersonIds: [g.leadId] });
        await boardResetReview(other, board, { reason: 'not this lead', wrongPerson: true });
        await close(other);
        await fixtureClient.person.update({ where: { id: g.lead2Id }, data: { lastBackgroundCheck: new Date() } });
        await expect(reopen(other)).rejects.toMatchObject({ code: 'wrong_phase' });
        expect((await row(other)).status).toBe('ARCHIVED');
    });

    it('treats a person a wrong-person reset cleared off the review as its subject', async () => {
        const f = await family();
        const reviewId = await unnamedReview(f);
        await attest(revA, reviewId, { result: 'REJECT', note: 'concerning', subjectPersonIds: [f.leadId] });
        await boardResetReview(reviewId, board, { reason: 'not this lead', wrongPerson: true });
        await attest(revB, reviewId, { result: 'APPROVE', subjectPersonIds: [f.lead2Id] });
        await close(reviewId);
        await ownReview(f.leadId);
        await expect(reopen(reviewId)).rejects.toMatchObject({ code: 'wrong_phase' });
    });

    it('a rejection reopened onto a household that became active shows as disputed there, blocked or sent back', async () => {
        for (const sentBack of [false, true]) {
            const f = await family('PENDING_RENEWAL', { kind: 'RENEWAL', membership: 'ACTIVE' });
            const own = await ownReview(f.adultId);
            await attest(revA, own, { result: 'REJECT', note: 'concerning' });
            if (sentBack) await boardResetReview(own, board, { reason: 'recheck' });
            await close(own);
            expect(await standingOf(f.householdId, f.adultId)).toBe('NONE');
            await reopen(own);
            expect((await row(own)).status).toBe(sentBack ? 'PENDING_BG_REVIEW' : 'BLOCKED');
            expect(await standingOf(f.householdId, f.adultId)).toBe('DISPUTED');
            expect(await standingOf(f.householdId, f.leadId)).toBe('NONE');
            expect((await prisma.orgMembership.findUniqueOrThrow({ where: { id: f.orgMembershipId } })).status).toBe('ACTIVE');
        }
    });

    it('a plain reset after a reopen sends the review back as any reset does', async () => {
        const { f, own } = await blockedFamily();
        await close(own);
        await reopen(own);
        await boardResetReview(own, board, { reason: 'recheck' });
        expect(await row(own)).toMatchObject({ status: 'PENDING_BG_REVIEW' });
        expect(await prisma.backgroundCheckAttestation.count({ where: { processId: own } })).toBe(0);
        expect(await standingOf(f.householdId, f.adultId)).toBe('DISPUTED');
        expect((await row(f.appId)).status).toBe('PENDING_EXTERNAL_ACTION');
    });

    it('release: a close lifts the block itself, and a reopen after a release leaves the released application where it is', async () => {
        const { f, own } = await blockedFamily();
        const elsewhere = await prisma.household.create({ data: { name: `${TAG} moved-to ${seq++}` } });
        await fixtureClient.person.update({ where: { id: f.adultId }, data: { isHouseholdLead: true, householdId: elsewhere.id } });
        await releaseDepartedRejection(f.appId, board, 'moved out');
        const released = (await row(f.appId)).status;
        expect(released).not.toBe('BLOCKED');
        await close(own);
        await reopen(own);
        expect((await row(f.appId)).status).toBe(released);

        const g = await blockedFamily();
        await close(g.own);
        await expect(releaseDepartedRejection(g.f.appId, board, 'moved out')).rejects.toMatchObject({ code: 'wrong_phase' });
    });

    it('#3509: an application closed and reopened while blocked still resumes when its review is closed as the wrong person', async () => {
        const { f, own } = await blockedFamily();
        await prisma.$transaction(async (tx) => closeHouseholdApplications(tx, await lockOpenApplications(tx, f.orgMembershipId), personActor(board), 'deny'));
        await unarchiveApplication(f.appId, board);
        expect((await row(f.appId)).status).toBe('BLOCKED');
        await close(own);
        expect((await row(f.appId)).status).toBe('PENDING_EXTERNAL_ACTION');
    });
});

describe('gap 3: activation re-reads the leads\' check dates under its lock', () => {
    async function clearedAtPayment(leadCheck: Date | null) {
        const f = await family('PENDING_PAYMENT', { consent: true, leadCheck });
        await prisma.orgMembershipProcess.update({ where: { id: f.appId }, data: { bgClearedAt: new Date() } });
        return f;
    }
    const membershipOf = async (id: number) => (await prisma.orgMembership.findUniqueOrThrow({ where: { id } })).status;

    it('records a payment but holds it once no lead has a valid date', async () => {
        const f = await clearedAtPayment(null);
        await activate(f.appId, { via: 'manual', actorId: board });
        const app = await row(f.appId);
        expect(app.paidAt).not.toBeNull();
        expect(app).toMatchObject({ status: 'PENDING_BG_CLEARANCE', bgClearedAt: null });
        expect(await membershipOf(f.orgMembershipId)).toBe('NONE');
    });

    it.each(['leadId', 'adultId'] as const)('activates on a valid lead date after one reviewer rejected the check of %s', async (who) => {
        const f = await clearedAtPayment(new Date());
        await attest(revA, await ownReview(f[who]), { result: 'REJECT', note: 'concerning' });
        await activate(f.appId, { via: 'manual', actorId: board });
        expect((await row(f.appId)).status).toBe('ACTIVE');
        expect(await membershipOf(f.orgMembershipId)).toBe('ACTIVE');
    });

    it('holds the payment after two reviewers rejected the only lead with a date', async () => {
        const f = await clearedAtPayment(new Date());
        const own = await ownReview(f.leadId);
        await attest(revA, own, { result: 'REJECT', note: 'concerning' });
        await attest(revB, own, { result: 'REJECT', note: 'agreed' });
        await activate(f.appId, { via: 'manual', actorId: board });
        expect((await row(f.appId)).status).toBe('PENDING_BG_CLEARANCE');
        expect(await membershipOf(f.orgMembershipId)).toBe('NONE');
    });
});

describe('gap 4: a rejection leaves the application where it is', () => {
    it.each(['INTAKE', 'PENDING_RENEWAL', 'PENDING_EXTERNAL_ACTION'] as const)('at %s, through the rejection and its reset', async (status) => {
        const f = await family(status, { kind: status === 'PENDING_RENEWAL' ? 'RENEWAL' : 'INITIAL', membership: status === 'PENDING_RENEWAL' ? 'ACTIVE' : 'NONE', signed: false });
        const own = await ownReview(f.adultId);
        await attest(revA, own, { result: 'REJECT', note: 'concerning' });
        expect((await row(f.appId)).status).toBe(status);
        await boardResetReview(own, board, { reason: 'recheck' });
        expect((await row(f.appId)).status).toBe(status);
    });

    it('resumes one already held at payment with no consent at the external step, never at payment', async () => {
        const f = await family('PENDING_PAYMENT', { consent: false });
        const own = await ownReview(f.adultId);
        await attest(revA, own, { result: 'REJECT', note: 'concerning' });
        await holdApplication(fixtureClient, f.appId, [own]);
        await boardResetReview(own, board, { reason: 'recheck' });
        expect((await row(f.appId)).status).toBe('PENDING_EXTERNAL_ACTION');
    });

    it('reopens an application to its step while an adult is rejected', async () => {
        const f = await family('PENDING_PAYMENT', { consent: true });
        await archiveApplication(f.appId, board);
        await ownReview(f.adultId, 'BLOCKED');
        await unarchiveApplication(f.appId, board);
        expect((await row(f.appId)).status).toBe('PENDING_PAYMENT');
    });
});

describe('gap 6: the Board self-reset bar covers the requested household', () => {
    it("refuses a Board member resetting a review their own household asked for", async () => {
        const f = await family();
        const reviewId = await unnamedReview(f);
        await prisma.person.update({ where: { id: f.lead2Id }, data: { isBoardMember: true, roles: roleRows({ isBoardMember: true }) } });
        await expect(boardResetReview(reviewId, f.lead2Id, { reason: 'x' })).rejects.toMatchObject({ code: 'same_household_applicant' });
    });
});

describe('gap 8: household rows blocked before cutover', () => {
    it('still resets a household row blocked by a household attestation, and refuses one a check review blocked', async () => {
        const f = await family('PENDING_PAYMENT', { consent: true });
        await prisma.backgroundCheckAttestation.create({ data: { processId: f.appId, reviewerId: revA, result: 'REJECT', note: 'legacy' } });
        await fixtureClient.orgMembershipProcess.update({ where: { id: f.appId }, data: applicationTracks('INITIAL', 'BLOCKED', { legacyBlock: true }) });
        await prisma.auditLog.create({ data: { actorId: revA, action: 'EDIT', tableName: 'OrgMembershipProcess', affectedEntityId: f.appId, oldData: { status: 'PENDING_PAYMENT' }, newData: { status: 'BLOCKED', reason: 'reviewer reject' } } });
        await boardResetReview(f.appId, board, { reason: 'legacy cleanup' });
        expect((await row(f.appId)).status).toBe('PENDING_EXTERNAL_ACTION');
        expect(await prisma.backgroundCheckAttestation.count({ where: { processId: f.appId } })).toBe(0);

        const g = await family('PENDING_PAYMENT', { consent: true });
        const own = await ownReview(g.adultId);
        await attest(revA, own, { result: 'REJECT', note: 'concerning' });
        await holdApplication(fixtureClient, g.appId, [own]);
        await expect(boardResetReview(g.appId, board, { reason: 'x' })).rejects.toMatchObject({ code: 'wrong_phase' });
        expect((await row(g.appId)).status).toBe('BLOCKED');
    });

    it('refuses resetting a household application that is still waiting', async () => {
        const f = await family('PENDING_PAYMENT', { consent: true });
        await expect(boardResetReview(f.appId, board, { reason: 'x' })).rejects.toMatchObject({ code: 'wrong_phase' });
    });
});

describe('a rejection and both households', () => {
    it("leaves the subject's new household and the one that asked where they are", async () => {
        const f = await family();
        const reviewId = await unnamedReview(f);
        await attest(revA, reviewId, { result: 'APPROVE', subjectPersonIds: [f.leadId] });
        const g = await family('PENDING_PAYMENT', { consent: true });
        await fixtureClient.person.update({ where: { id: f.leadId }, data: { householdId: g.householdId } });

        await expect(attest(revB, reviewId, { result: 'REJECT', note: 'concerning' })).resolves.toMatchObject({ status: 'BLOCKED' });
        expect((await row(g.appId)).status).toBe('PENDING_PAYMENT');
        expect((await row(f.appId)).status).toBe('PENDING_PAYMENT');
    });
});

describe('the Board hears of each rejection once', () => {
    it('emails the Board when an adult in an ACTIVE household is rejected, and changes nothing on the membership', async () => {
        const f = await family('ACTIVE', { membership: 'ACTIVE', paid: true, consent: true });
        const reviewId = await ownReview(f.adultId);
        await attest(revA, reviewId, { result: 'REJECT', note: 'concerning' });
        expect((await row(reviewId)).status).toBe('BLOCKED');
        expect((await row(f.appId)).status).toBe('ACTIVE');
        expect(notifyBoardCheckRejected).toHaveBeenCalledTimes(1);
        expect(notifyBoardCheckRejected).toHaveBeenCalledWith(expect.anything(), reviewId, 'waiting');
        expect(withdrawOutbox).not.toHaveBeenCalled();
        expect(notifyBoardPaidReject).not.toHaveBeenCalled();
    });

    it('emails the Board when a person whose household is at payment is rejected, and leaves the application there', async () => {
        const f = await family('PENDING_PAYMENT', { consent: true });
        const reviewId = await ownReview(f.adultId);
        await attest(revA, reviewId, { result: 'REJECT' });
        expect((await row(f.appId)).status).toBe('PENDING_PAYMENT');
        expect(notifyBoardCheckRejected).toHaveBeenCalledWith(expect.anything(), reviewId, 'waiting');
        expect(withdrawOutbox).not.toHaveBeenCalled();
        expect(notifyBoardPaidReject).not.toHaveBeenCalled();
    });

    it('emails the Board when a person in a household with no membership is rejected', async () => {
        const household = await prisma.household.create({ data: { name: `${TAG} no membership ${seq++}` } });
        const person = await fixtureClient.person.create({ data: { name: `Loner ${seq}`, email: `loner-${seq}-${TAG}@example.com`, isHouseholdLead: true, householdId: household.id } });
        const reviewId = await ownReview(person.id);
        await attest(revA, reviewId, { result: 'REJECT' });
        expect(notifyBoardCheckRejected).toHaveBeenCalledWith(expect.anything(), reviewId, 'waiting');
    });

    it('sends one email per decision: none on a retry or a re-settle, one for a second rejection, and one after a Board reset and a new rejection', async () => {
        const f = await family('ACTIVE', { membership: 'ACTIVE', paid: true, consent: true });
        const reviewId = await ownReview(f.adultId);
        await attest(revA, reviewId, { result: 'REJECT' });
        await expect(attest(revA, reviewId, { result: 'REJECT' })).rejects.toBeDefined();
        await settleHouseholdBg(f.householdId);
        expect(notifyBoardCheckRejected).toHaveBeenCalledTimes(1);
        await attest(revB, reviewId, { result: 'REJECT' });
        expect(notifyBoardCheckRejected).toHaveBeenCalledTimes(2);
        expect(notifyBoardCheckRejected).toHaveBeenLastCalledWith(expect.anything(), reviewId, 'decided');

        await boardResetReview(reviewId, board, { reason: 'recheck' });
        await attest(revB, reviewId, { result: 'REJECT' });
        expect(notifyBoardCheckRejected).toHaveBeenCalledTimes(3);
        expect(notifyBoardCheckRejected).toHaveBeenLastCalledWith(expect.anything(), reviewId, 'waiting');
    });
});

describe('a second decision after a rejection', () => {
    const CHECKED_ON = new Date('2026-06-01T00:00:00.000Z');
    const checkDate = async (id: number) => (await prisma.person.findUniqueOrThrow({ where: { id } })).lastBackgroundCheck;
    const decisions = (id: number) => prisma.backgroundCheckAttestation.findMany({ where: { processId: id }, orderBy: { id: 'asc' }, select: { reviewerId: true, result: true } });

    /** An adult of an ACTIVE household, holding a check date, whose new review revA rejected. */
    async function rejectedOnce() {
        const f = await family('ACTIVE', { membership: 'ACTIVE', paid: true, consent: true });
        await fixtureClient.person.update({ where: { id: f.adultId }, data: { lastBackgroundCheck: CHECKED_ON } });
        const own = await ownReview(f.adultId);
        await attest(revA, own, { result: 'REJECT', note: 'concerning' });
        return { f, own };
    }

    async function rejectedTwice() {
        const r = await rejectedOnce();
        await attest(revB, r.own, { result: 'REJECT', note: 'agreed' });
        return r;
    }

    it('stays in the queue of reviewers who can still decide it, and keeps the check date', async () => {
        const { f, own } = await rejectedOnce();
        expect(await eligibleReviewProcessIds(revB)).toContain(own);
        expect(await eligibleReviewProcessIds(revA)).not.toContain(own);
        expect(await ownRejectedProcessIds(revA)).toContain(own);
        expect(await checkDate(f.adultId)).toEqual(CHECKED_ON);

        const home = await prisma.person.findUniqueOrThrow({ where: { id: revA }, select: { householdId: true } });
        const reviewerRole = { isBackgroundCheckReviewer: true };
        const { id: mate } = await fixtureClient.person.create({ data: { name: 'Mate', email: `mate-${seq++}-${TAG}@example.com`, householdId: home.householdId, ...reviewerRole, roles: roleRows(reviewerRole) } });
        expect(await eligibleReviewProcessIds(mate)).not.toContain(own);
        await expect(attest(mate, own, { result: 'REJECT' })).rejects.toMatchObject({ code: 'same_household_reviewer' });
        await expect(attest(revA, own, { result: 'REJECT' })).rejects.toMatchObject({ code: 'already_attested' });

        await prisma.person.update({ where: { id: f.lead2Id }, data: { isBackgroundCheckReviewer: true, roles: roleRows({ isBackgroundCheckReviewer: true }) } });
        expect(await eligibleReviewProcessIds(f.lead2Id)).not.toContain(own);
        await expect(attest(f.lead2Id, own, { result: 'REJECT' })).rejects.toMatchObject({ code: 'same_household_applicant' });
    });

    it.each([['REJECT', 'APPROVE'], ['APPROVE', 'REJECT']] as const)('%s then %s is split: nobody decides it until the Board resets it, and two approvals then clear it', async (one, two) => {
        const f = await family('ACTIVE', { membership: 'ACTIVE', paid: true, consent: true });
        await fixtureClient.person.update({ where: { id: f.adultId }, data: { lastBackgroundCheck: CHECKED_ON } });
        const own = await ownReview(f.adultId);
        await attest(revA, own, { result: one });
        await attest(revB, own, { result: two });

        expect((await row(own)).status).toBe('BLOCKED');
        expect(await checkDate(f.adultId)).toEqual(CHECKED_ON);
        expect(notifyBoardCheckRejected).toHaveBeenLastCalledWith(expect.anything(), own, 'split');
        expect(await eligibleReviewProcessIds(revC)).not.toContain(own);
        for (const result of ['APPROVE', 'REJECT'] as const) await expect(attest(revC, own, { result })).rejects.toMatchObject({ code: 'wrong_phase' });

        await boardResetReview(own, board, { reason: 'decide again' });
        expect(await decisions(own)).toEqual([]);
        expect(await eligibleReviewProcessIds(revA)).toContain(own);
        await attest(revA, own, { result: 'APPROVE' });
        await attest(revB, own, { result: 'APPROVE' });
        expect((await row(own)).status).toBe('ACTIVE');
    });

    it('ends the check date on two rejections, keeps both decisions and the old date in the audit, and leaves the household as it is', async () => {
        const { f, own } = await rejectedTwice();
        expect(await checkDate(f.adultId)).toBeNull();
        expect((await row(own)).status).toBe('BLOCKED');
        expect((await prisma.orgMembership.findUniqueOrThrow({ where: { id: f.orgMembershipId } })).status).toBe('ACTIVE');
        expect((await row(f.appId)).status).toBe('ACTIVE');
        expect((await audits(own)).at(-1)).toMatchObject({
            actorId: revB,
            oldData: expect.objectContaining({ lastBackgroundCheck: '2026-06-01' }),
            newData: expect.objectContaining({
                action: 'second rejection',
                subjectPersonId: f.adultId,
                lastBackgroundCheck: null,
                attestations: [expect.objectContaining({ reviewerId: revA, result: 'REJECT', note: 'concerning' }), expect.objectContaining({ reviewerId: revB, result: 'REJECT', note: 'agreed' })],
            }),
        });
    });

    it('refuses everyone but the Board after two rejections, the rejectors included', async () => {
        const { own } = await rejectedTwice();
        for (const reviewer of [revA, revB, revC]) {
            await expect(attest(reviewer, own, { result: 'APPROVE' })).rejects.toMatchObject({ code: 'wrong_phase' });
            expect(await eligibleReviewProcessIds(reviewer)).not.toContain(own);
            expect(await ownRejectedProcessIds(reviewer)).not.toContain(own);
        }
    });

    it('opens no new review for the person by itself', async () => {
        const { f } = await rejectedTwice();
        await settleHouseholdBg(f.householdId);
        await settleApplicationsAwaitingCheck();
        expect(await prisma.orgMembershipProcess.count({ where: { kind: 'PERSON_BG', subjectPersonId: f.adultId } })).toBe(1);
    });

    it('gives the old date back when the Board resets it', async () => {
        const { f, own } = await rejectedTwice();
        await boardResetReview(own, board, { reason: 'decide again' });
        expect(await checkDate(f.adultId)).toEqual(CHECKED_ON);
        expect((await audits(own)).some((a) => (a.newData as { checkDateGivenBack?: string } | null)?.checkDateGivenBack === '2026-06-01')).toBe(true);
    });

    it('gives the date back to the person a wrong-person reset takes off the review', async () => {
        const f = await family('ACTIVE', { membership: 'ACTIVE', paid: true, consent: true });
        await fixtureClient.person.update({ where: { id: f.leadId }, data: { lastBackgroundCheck: CHECKED_ON } });
        const reviewId = (await fixtureClient.orgMembershipProcess.create({ data: { kind: 'PERSON_BG', ...applicationTracks('PERSON_BG', 'PENDING_BG_REVIEW'), requestedForHouseholdId: f.householdId, bgConsentAt: new Date() } })).id;
        await attest(revA, reviewId, { result: 'REJECT', subjectPersonIds: [f.leadId] });
        await attest(revB, reviewId, { result: 'REJECT' });
        expect(await checkDate(f.leadId)).toBeNull();
        await boardResetReview(reviewId, board, { reason: 'the other parent', wrongPerson: true });
        expect(await checkDate(f.leadId)).toEqual(CHECKED_ON);
    });

    it('gives the date back on a wrong-person close, and ends it again on a reopen', async () => {
        const { f, own } = await rejectedTwice();
        await boardResetReview(own, board, { reason: 'the report is another person', closeAsWrongPerson: true });
        expect(await checkDate(f.adultId)).toEqual(CHECKED_ON);
        await boardReopenWrongPersonClose(own, board, 'it was them after all');
        expect(await checkDate(f.adultId)).toBeNull();
        expect((await row(own)).status).toBe('BLOCKED');
        await boardResetReview(own, board, { reason: 'decide again' });
        expect(await checkDate(f.adultId)).toEqual(CHECKED_ON);
    });
});
