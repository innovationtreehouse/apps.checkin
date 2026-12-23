/**
 * @jest-environment node
 */
/**
 * Who stays on the pickup list. One live approval per adult, a Board revoke that takes
 * the adult off the list, a Board reset that cannot put them back,
 * and an expiry date that counts without waiting for the nightly sweep.
 */

import { GET as OPERATIONAL } from '@/app/api/trusted-adults/operational/route';
import {
    createTrustedAdult,
    decideReview,
    resetReview,
    revokeReview,
    renewTrustedAdult,
    resubmitWithChanges,
    runExpirySweep,
    withdrawTrustedAdult,
    TrustedAdultError,
    answerInfoRequest,
} from '@/lib/trusted-adult/service';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { getServerSession } from 'next-auth/next';
import { deleteMembershipsWithDependents } from '@/test-helpers/membershipCleanup';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
const sendEmail = jest.fn().mockResolvedValue(true);
jest.mock('@/lib/email', () => ({
    sendEmail: (...a: unknown[]) => sendEmail(...a),
    runPaced: (tasks: Array<() => Promise<unknown>>) => Promise.all(tasks.map((t) => t())),
}));
// An outbox send reaches the same mock as a direct send: recipient, subject and html. Like the
// real transport it never rejects: a false or a rejection answers failed.
jest.mock('@/lib/emailTransport', () => ({
    deliverEmail: async (to: string, subject: string, html: string) => {
        const sent = await Promise.resolve(sendEmail(to, subject, html)).catch(() => false);
        return sent ? { outcome: 'sent', messageId: null } : { outcome: 'failed', reason: 'mock send failed' };
    },
}));

const TAG = 'trustedadult-pickup-safety-test';
const SHARED = 'Grandma may pick up the kids.';
const DAY_MS = 86400000;

describe('trusted-adult pickup list safety', () => {
    let householdId = 0;
    let leadId = 0;
    let boardId = 0;
    let boardHouseholdId = 0;

    async function wipe() {
        const hhs = await prisma.household.findMany({ where: { name: { contains: TAG } }, select: { id: true } });
        const ids = hhs.map((h) => h.id);
        if (ids.length) {
            await prisma.trustedAdultReview.deleteMany({ where: { householdId: { in: ids } } });
            await prisma.trustedAdult.deleteMany({ where: { householdId: { in: ids } } });
            await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: ids } });
            await prisma.person.deleteMany({ where: { householdId: { in: ids } } });
            await prisma.household.deleteMany({ where: { id: { in: ids } } });
        }
    }

    beforeAll(async () => {
        await wipe();
        const hh = await prisma.household.create({ data: { name: `Family HH ${TAG}` } });
        householdId = hh.id;
        leadId = (await fixtureClient.person.create({
            data: { name: 'Lead', email: `lead-${TAG}@ex.com`, householdId, isHouseholdLead: true },
        })).id;
        const boardHh = await prisma.household.create({ data: { name: `Board HH ${TAG}` } });
        boardHouseholdId = boardHh.id;
        boardId = (await fixtureClient.person.create({
            data: { name: 'Boardie', email: `board-${TAG}@ex.com`, isBoardMember: true, isHouseholdLead: true, householdId: boardHh.id },
        })).id;
    });

    afterAll(async () => {
        await wipe();
        await prisma.$disconnect();
    });

    beforeEach(async () => {
        jest.restoreAllMocks();
        sendEmail.mockClear();
        await prisma.trustedAdultReview.deleteMany({ where: { householdId } });
        await prisma.trustedAdult.deleteMany({ where: { householdId } });
        await deleteMembershipsWithDependents(fixtureClient, { householdId });
    });

    const disclose = () =>
        createTrustedAdult({
            householdId,
            trustedAdultName: 'Jane External',
            trustedAdultEmail: 'jane@example.com',
            familyContext: 'Our nanny; may collect the kids.',
            disclosedById: leadId,
        });

    async function discloseApproved() {
        const ta = await disclose();
        await decideReview(ta.reviews[0].id, boardId, { decision: 'APPROVE', sharedNote: SHARED });
        return { taId: ta.id, firstReviewId: ta.reviews[0].id };
    }

    // A renewal opens only inside the expiry warning window; move the live approval there.
    const intoRenewalWindow = (taId: number) =>
        prisma.trustedAdultReview.updateMany({ where: { trustedAdultId: taId, status: 'APPROVED' }, data: { reviewBy: new Date(Date.now() + 10 * 86_400_000) } });

    async function onPickupList(taId: number): Promise<boolean> {
        (getServerSession as jest.Mock).mockResolvedValue({
            user: { id: boardId, householdId: boardHouseholdId, isSysadmin: false, isBoardMember: true, isKeyholder: false, isBackgroundCheckReviewer: false },
        });
        const body = await (await OPERATIONAL(new Request('http://localhost:4000/api/trusted-adults/operational') as never)).json();
        return body.trustedAdults.some((t: { id: number }) => t.id === taId);
    }

    const statuses = async (taId: number) =>
        (await prisma.trustedAdultReview.findMany({ where: { trustedAdultId: taId }, orderBy: { id: 'asc' } })).map((r) => String(r.status));

    const lapse = (reviewId: number) =>
        prisma.trustedAdultReview.update({ where: { id: reviewId }, data: { reviewBy: new Date(Date.now() - DAY_MS) } });

    describe('one live approval per adult', () => {
        it('approving a renewal retires the prior approval, and audits it', async () => {
            const { taId, firstReviewId } = await discloseApproved();
            await intoRenewalWindow(taId);
            const renewal = await renewTrustedAdult(taId, leadId);
            await decideReview(renewal.id, boardId, { decision: 'APPROVE', sharedNote: SHARED });

            expect(await statuses(taId)).toEqual(['SUPERSEDED', 'APPROVED']);
            const audits = await prisma.auditLog.findMany({ where: { tableName: 'TrustedAdult', affectedEntityId: taId } });
            expect(audits.some((a) => JSON.stringify(a.newData).includes('SUPERSEDED') && JSON.stringify(a.newData).includes(String(firstReviewId)))).toBe(true);
        });

        it('approving a MODIFIED review retires the prior approval', async () => {
            const { taId } = await discloseApproved();
            const changed = await resubmitWithChanges(taId, leadId, {
                trustedAdultName: 'Jane Changed',
                trustedAdultEmail: 'jane@example.com',
                familyContext: 'Updated.',
            });
            await decideReview(changed.id, boardId, { decision: 'APPROVE', sharedNote: SHARED });
            expect(await statuses(taId)).toEqual(['SUPERSEDED', 'APPROVED']);
        });

        it('a pending renewal leaves the prior approval live', async () => {
            const { taId } = await discloseApproved();
            await intoRenewalWindow(taId);
            await renewTrustedAdult(taId, leadId);
            expect(await statuses(taId)).toEqual(['APPROVED', 'PENDING_BOARD_REVIEW']);
            expect(await onPickupList(taId)).toBe(true);
        });
    });

    describe('Board override', () => {
        it('revoking a renewed adult takes them off the pickup list', async () => {
            const { taId } = await discloseApproved();
            await intoRenewalWindow(taId);
            const renewal = await renewTrustedAdult(taId, leadId);
            await decideReview(renewal.id, boardId, { decision: 'APPROVE', sharedNote: SHARED });

            await revokeReview(renewal.id, boardId);

            expect(await onPickupList(taId)).toBe(false);
        });

        it('revoke on a declined change also ends the approval beneath it', async () => {
            const { taId } = await discloseApproved();
            await intoRenewalWindow(taId);
            const renewal = await renewTrustedAdult(taId, leadId);
            await decideReview(renewal.id, boardId, { decision: 'DENY' });
            expect(await onPickupList(taId)).toBe(true);

            await revokeReview(renewal.id, boardId);

            expect(await onPickupList(taId)).toBe(false);
        });

        it('resetting a first approval takes the adult off the pickup list until the board decides again', async () => {
            const { taId, firstReviewId } = await discloseApproved();

            await resetReview(firstReviewId, boardId, 'Approved the wrong adult.');

            expect(await statuses(taId)).toEqual(['PENDING_BOARD_REVIEW']);
            expect(await onPickupList(taId)).toBe(false);
        });

        it('resetting an approved renewal leaves the earlier approval on the pickup list', async () => {
            const { taId } = await discloseApproved();
            await intoRenewalWindow(taId);
            const renewal = await renewTrustedAdult(taId, leadId);
            await decideReview(renewal.id, boardId, { decision: 'APPROVE', sharedNote: SHARED });

            await resetReview(renewal.id, boardId, 'Renewal needs a second look.');

            expect(await statuses(taId)).toEqual(['APPROVED', 'PENDING_BOARD_REVIEW']);
            expect(await onPickupList(taId)).toBe(true);
        });

        it('re-approving a reset renewal retires the earlier approval again, on the same end date', async () => {
            const { taId } = await discloseApproved();
            await intoRenewalWindow(taId);
            const renewal = await renewTrustedAdult(taId, leadId);
            const first = await decideReview(renewal.id, boardId, { decision: 'APPROVE', sharedNote: SHARED });
            await resetReview(renewal.id, boardId, 'Renewal needs a second look.');

            const again = await decideReview(renewal.id, boardId, { decision: 'APPROVE', sharedNote: SHARED });

            expect(await statuses(taId)).toEqual(['SUPERSEDED', 'APPROVED']);
            expect(again.reviewBy).toEqual(first.reviewBy);
        });

        it('resetting a renewal leaves a retired approval revoked if it was revoked since', async () => {
            const { taId, firstReviewId } = await discloseApproved();
            await intoRenewalWindow(taId);
            const renewal = await renewTrustedAdult(taId, leadId);
            await decideReview(renewal.id, boardId, { decision: 'APPROVE', sharedNote: SHARED });
            await prisma.trustedAdultReview.update({ where: { id: firstReviewId }, data: { status: 'REVOKED' } });

            await resetReview(renewal.id, boardId, 'Renewal needs a second look.');

            expect(await statuses(taId)).toEqual(['REVOKED', 'PENDING_BOARD_REVIEW']);
            expect(await onPickupList(taId)).toBe(false);
        });

        it('revoke from a stale page on a superseded review still ends the live approval', async () => {
            const { taId, firstReviewId } = await discloseApproved();
            await intoRenewalWindow(taId);
            const renewal = await renewTrustedAdult(taId, leadId);
            await decideReview(renewal.id, boardId, { decision: 'APPROVE', sharedNote: SHARED });

            await revokeReview(firstReviewId, boardId);

            expect(await statuses(taId)).toEqual(['REVOKED', 'REVOKED']);
            expect(await onPickupList(taId)).toBe(false);
        });

        it('reset from a stale page refuses an adult the household withdrew', async () => {
            const { taId, firstReviewId } = await discloseApproved();
            await withdrawTrustedAdult(taId, leadId);

            await expect(resetReview(firstReviewId, boardId, 'Stale page.')).rejects.toMatchObject({ code: 'wrong_phase' });

            expect(await statuses(taId)).toEqual(['REVOKED']);
            expect(await onPickupList(taId)).toBe(false);
        });

        it('reset refuses a review the household has since moved past', async () => {
            const ta = await disclose();
            await decideReview(ta.reviews[0].id, boardId, { decision: 'DENY' });
            await renewTrustedAdult(ta.id, leadId);

            await expect(resetReview(ta.reviews[0].id, boardId, 'Stale page.')).rejects.toBeInstanceOf(TrustedAdultError);

            expect(await statuses(ta.id)).toEqual(['DENIED', 'PENDING_BOARD_REVIEW']);
        });

        it('reset refuses when the household is denied', async () => {
            const ta = await disclose();
            await decideReview(ta.reviews[0].id, boardId, { decision: 'DENY' });
            await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId, status: 'DENIED' } });

            await expect(resetReview(ta.reviews[0].id, boardId, 'Second look.')).rejects.toMatchObject({ code: 'wrong_phase' });

            expect(await statuses(ta.id)).toEqual(['DENIED']);
        });

    });

    describe('denied household', () => {
        it('naming a trusted adult is refused when the household is denied', async () => {
            await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId, status: 'DENIED' } });

            await expect(disclose()).rejects.toMatchObject({ code: 'wrong_phase' });

            expect(await prisma.trustedAdult.count({ where: { householdId } })).toBe(0);
        });

        it("naming a trusted adult is refused when the adult's own household is denied", async () => {
            const adultHh = await prisma.household.create({ data: { name: `Adult HH ${TAG}` } });
            const adult = await fixtureClient.person.create({ data: { name: 'Denied Gran', isHouseholdLead: true, householdId: adultHh.id } });
            await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: adultHh.id, status: 'DENIED' } });

            await expect(createTrustedAdult({
                householdId,
                trustedAdultPersonId: adult.id,
                trustedAdultName: 'Denied Gran',
                trustedAdultEmail: 'gran@example.com',
                familyContext: 'May collect the kids.',
                disclosedById: leadId,
            })).rejects.toMatchObject({ code: 'wrong_phase' });

            expect(await prisma.trustedAdult.count({ where: { householdId } })).toBe(0);
        });

        it('the Board cannot approve a review once the household is denied', async () => {
            const ta = await disclose();
            await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId, status: 'DENIED' } });

            await expect(decideReview(ta.reviews[0].id, boardId, { decision: 'APPROVE', sharedNote: SHARED }))
                .rejects.toMatchObject({ code: 'wrong_phase' });

            expect(await statuses(ta.id)).toEqual(['PENDING_BOARD_REVIEW']);
            expect(await onPickupList(ta.id)).toBe(false);
        });

        it("the Board cannot approve a review once the adult's own household is denied", async () => {
            const adultHh = await prisma.household.create({ data: { name: `Adult HH ${TAG}` } });
            const adult = await fixtureClient.person.create({ data: { name: 'Gran Later Denied', isHouseholdLead: true, householdId: adultHh.id } });
            const ta = await createTrustedAdult({
                householdId,
                trustedAdultPersonId: adult.id,
                trustedAdultName: 'Gran Later Denied',
                trustedAdultEmail: 'gran-later@example.com',
                familyContext: 'May collect the kids.',
                disclosedById: leadId,
            });
            await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: adultHh.id, status: 'DENIED' } });

            await expect(decideReview(ta.reviews[0].id, boardId, { decision: 'APPROVE', sharedNote: SHARED }))
                .rejects.toMatchObject({ code: 'wrong_phase' });

            expect(await statuses(ta.id)).toEqual(['PENDING_BOARD_REVIEW']);
        });

        it('the Board cannot approve a renewal once the household is denied', async () => {
            const { taId } = await discloseApproved();
            await intoRenewalWindow(taId);
            const renewal = await renewTrustedAdult(taId, leadId);
            await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId, status: 'DENIED' } });

            await expect(decideReview(renewal.id, boardId, { decision: 'APPROVE', sharedNote: SHARED }))
                .rejects.toMatchObject({ code: 'wrong_phase' });

            expect(await statuses(taId)).toEqual(['APPROVED', 'PENDING_BOARD_REVIEW']);
        });

        it('the Board cannot approve a change once the household is denied', async () => {
            const { taId } = await discloseApproved();
            const change = await resubmitWithChanges(taId, leadId, {
                trustedAdultName: 'Jane Renamed',
                trustedAdultEmail: 'jane@example.com',
                familyContext: 'Our nanny; may collect the kids.',
            });
            await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId, status: 'DENIED' } });

            await expect(decideReview(change.id, boardId, { decision: 'APPROVE', sharedNote: SHARED }))
                .rejects.toMatchObject({ code: 'wrong_phase' });

            expect(await statuses(taId)).toEqual(['APPROVED', 'PENDING_BOARD_REVIEW']);
            expect((await prisma.trustedAdult.findUniqueOrThrow({ where: { id: taId } })).trustedAdultName).toBe('Jane External');
        });

        it('a renewal is refused once the household is denied', async () => {
            const { taId } = await discloseApproved();
            await intoRenewalWindow(taId);
            await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId, status: 'DENIED' } });

            await expect(renewTrustedAdult(taId, leadId)).rejects.toMatchObject({ code: 'wrong_phase' });

            expect(await statuses(taId)).toEqual(['APPROVED']);
        });

        it("a change is refused once the adult's own household is denied", async () => {
            const adultHh = await prisma.household.create({ data: { name: `Adult HH ${TAG}` } });
            const adult = await fixtureClient.person.create({ data: { name: 'Gran Changed', isHouseholdLead: true, householdId: adultHh.id } });
            const ta = await createTrustedAdult({
                householdId,
                trustedAdultPersonId: adult.id,
                trustedAdultName: 'Gran Changed',
                trustedAdultEmail: 'gran-changed@example.com',
                familyContext: 'May collect the kids.',
                disclosedById: leadId,
            });
            await decideReview(ta.reviews[0].id, boardId, { decision: 'APPROVE', sharedNote: SHARED });
            await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: adultHh.id, status: 'DENIED' } });

            await expect(resubmitWithChanges(ta.id, leadId, {
                trustedAdultName: 'Gran Renamed',
                trustedAdultEmail: 'gran-changed@example.com',
                familyContext: 'May collect the kids.',
            })).rejects.toMatchObject({ code: 'wrong_phase' });

            expect(await statuses(ta.id)).toEqual(['APPROVED']);
        });

        it("the family's answer to a Board question is refused once the household is denied", async () => {
            const ta = await disclose();
            await decideReview(ta.reviews[0].id, boardId, { decision: 'REQUEST_INFO', note: 'Need dates.' });
            await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId, status: 'DENIED' } });

            await expect(answerInfoRequest(ta.id, leadId, {
                trustedAdultName: 'Jane External',
                trustedAdultEmail: 'jane@example.com',
                familyContext: 'Our nanny; may collect the kids.',
                reply: 'Weekdays only.',
            })).rejects.toMatchObject({ code: 'wrong_phase' });

            expect(await statuses(ta.id)).toEqual(['PENDING_SUBJECT_ACTION']);
        });

        it('a household with an active membership names and gets approval as before', async () => {
            await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId, status: 'ACTIVE' } });

            const { taId } = await discloseApproved();

            expect(await statuses(taId)).toEqual(['APPROVED']);
        });
    });

    describe('expiry counts without the sweep', () => {
        it('a lapsed approval leaves the pickup list before any sweep runs', async () => {
            const { taId, firstReviewId } = await discloseApproved();
            expect(await onPickupList(taId)).toBe(true);

            await lapse(firstReviewId);

            expect(await statuses(taId)).toEqual(['APPROVED']);
            expect(await onPickupList(taId)).toBe(false);
        });

        it('denying a change does not tell the family a lapsed approval still stands', async () => {
            const { taId, firstReviewId } = await discloseApproved();
            await intoRenewalWindow(taId);
            const renewal = await renewTrustedAdult(taId, leadId);
            await lapse(firstReviewId);
            sendEmail.mockClear();

            await decideReview(renewal.id, boardId, { decision: 'DENY' });

            expect(sendEmail).toHaveBeenCalled();
            expect(JSON.stringify(sendEmail.mock.calls)).not.toContain('valid until');
        });

        it('Deny & Revoke also retires a lapsed approval, so the sweep sends no later "expired" email', async () => {
            const { taId, firstReviewId } = await discloseApproved();
            await intoRenewalWindow(taId);
            const renewal = await renewTrustedAdult(taId, leadId);
            await lapse(firstReviewId);

            await decideReview(renewal.id, boardId, { decision: 'DENY', revokePriorApprovals: true });

            expect(await statuses(taId)).toEqual(['REVOKED', 'DENIED']);
        });
    });

    describe('expiry sweep', () => {
        it('flips a lapsed approval and notifies the family once', async () => {
            const { taId, firstReviewId } = await discloseApproved();
            await lapse(firstReviewId);
            sendEmail.mockClear();

            const first = await runExpirySweep(new Date());
            expect(first.expired).toBe(1);
            expect(await statuses(taId)).toEqual(['EXPIRED']);
            const emails = sendEmail.mock.calls.length;
            expect(emails).toBeGreaterThan(0);

            await runExpirySweep(new Date());
            expect(sendEmail.mock.calls.length).toBe(emails);
        });

        it('a household denial committing between the read and the write stays revoked, with no expired email', async () => {
            const { taId, firstReviewId } = await discloseApproved();
            await lapse(firstReviewId);
            sendEmail.mockClear();

            // Revokes the row just after the sweep has read it as lapsed.
            type FindMany = (args: { where?: { reviewBy?: { lt?: Date } } }) => Promise<unknown>;
            const delegate = prisma.trustedAdultReview as unknown as { findMany: FindMany };
            const realFindMany = delegate.findMany.bind(delegate);
            let raced = false;
            jest.spyOn(delegate, 'findMany').mockImplementation(async (args) => {
                const rows = await realFindMany(args);
                const readsLapsed = !!args.where?.reviewBy?.lt;
                if (readsLapsed && !raced) {
                    raced = true;
                    await prisma.trustedAdultReview.update({ where: { id: firstReviewId }, data: { status: 'REVOKED' } });
                }
                return rows;
            });
            const auditsBefore = await prisma.auditLog.count({ where: { tableName: 'TrustedAdult', affectedEntityId: taId } });

            const result = await runExpirySweep(new Date());

            expect(raced).toBe(true);
            expect(result.expired).toBe(0);
            expect(await statuses(taId)).toEqual(['REVOKED']);
            expect(sendEmail).not.toHaveBeenCalled();
            expect(await prisma.auditLog.count({ where: { tableName: 'TrustedAdult', affectedEntityId: taId } })).toBe(auditsBefore);
        });
    });
});
