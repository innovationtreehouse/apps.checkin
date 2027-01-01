/**
 * @jest-environment node
 */
/**
 * Integration coverage for the non-blocking background-check flow.
 *
 * The check is a PARALLEL track: after the contract is signed + a lead's check is
 * started (or a valid prior check exists), the application advances straight to
 * PENDING_PAYMENT. The membership only goes ACTIVE once BOTH payment and the
 * check are done — whichever finishes last. A valid prior check auto-clears the
 * requirement; a reject after payment blocks (and would need a manual refund).
 */

import { DELETE as DELETE_DESIGNATION } from '@/app/api/settings/membership/volunteer-designations/route';
import { getServerSession } from 'next-auth/next';
import { markContractSigned } from '@/lib/membership/external';
import { markCheckStarted } from '@/lib/membership/checkStarted';
import { markLeadCheckStarted } from '@/test-helpers/checkStarted';
import { normalizeAuditData } from '@/lib/auditPayload';
import { applyVolunteerFamilyStatus, attest, boardReopenWrongPersonClose, boardResetReview } from '@/lib/membership/review';
import { certifyPaymentPlan, activate, activateByProcessId } from '@/lib/membership/payment';
import { householdYear } from '@/lib/membership/lifecycle';
import { submitIntake } from '@/lib/membership/intake';
import { beginRenewal } from '@/lib/membership/renewal';
import { systemActor } from '@/lib/auditActor';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { roleRows } from '@/lib/dev/fixtureRoles';
import { snapshotBoardSettings } from '@/test-helpers/boardSettings';
import { sendEmail } from '@/lib/email';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@/generated/prisma/client';
import { testMembershipYear } from '@/test-helpers/membershipYear';
import { deleteMembershipsWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';
import { applicationTracks } from '@/test-helpers/applicationTracks';
import { holdApplication } from '@/test-helpers/heldApplication';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/email', () => ({
    sendEmail: jest.fn().mockResolvedValue(true),
    runPaced: (tasks: Array<() => Promise<unknown>>) => Promise.all(tasks.map((t) => t())),
}));

// The test's own held transaction runs on this connection, so the app's single connection waits on the lock, not on the pool.
const holder = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
afterAll(() => holder.$disconnect());

const TAG = 'bg-nonblocking-test';
// A boundary a month ahead puts today inside the next year's renewal window.
const BOUNDARY = new Date(Date.now() + 30 * 86400_000);
const FIXTURE_YEAR = testMembershipYear(BOUNDARY);

/** The year an application was opened for, which a Board certify here records. */
async function yearOf(processId: number): Promise<number> {
    const row = await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: processId }, select: { id: true, kind: true, membershipYear: true } });
    return householdYear(row);
}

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

/** A board member (notifyBoardPaidReject's recipient) in their own household. */
async function makeBoardMember(): Promise<number> {
    const r = await fixtureClient.person.create({
        data: { email: `board-${TAG}@example.com`, name: 'Board', isBoardMember: true, roles: roleRows({ isBoardMember: true }), isHouseholdLead: true, household: { create: { name: `Board HH ${TAG}` } } },
    });
    return r.id;
}

/** ACTIVE membership + lead with a valid prior check + a PENDING_RENEWAL process. */
async function makeFreshRenewal() {
    const hh = await prisma.household.create({ data: { name: `Renewal ${TAG} ${Math.random()}` } });
    const lead = await fixtureClient.person.create({
        data: { email: `rlead-${Math.random()}-${TAG}@example.com`, name: 'R Lead', isHouseholdLead: true, householdId: hh.id, lastBackgroundCheck: new Date() },
    });
    const m = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: hh.id, status: 'ACTIVE' } });
    const proc = await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: m.id, kind: 'RENEWAL', membershipYear: FIXTURE_YEAR, ...applicationTracks('RENEWAL', 'PENDING_RENEWAL') } });
    return { orgMembershipId: m.id, processId: proc.id, leadId: lead.id, leadEmail: lead.email! };
}

/** Applicant household + a lead + membership + a process at the given status. */
async function makeApplicant(status: 'PENDING_EXTERNAL_ACTION', extra: { lastBackgroundCheck?: Date } = {}) {
    const hh = await prisma.household.create({ data: { name: `Applicant ${TAG} ${Math.random()}` } });
    const lead = await fixtureClient.person.create({
        data: { email: `lead-${Math.random()}-${TAG}@example.com`, name: 'Lead Parent', isDeclaredAdult: true, isHouseholdLead: true, householdId: hh.id, lastBackgroundCheck: extra.lastBackgroundCheck ?? null },
    });
    const m = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: hh.id, status: 'NONE' } });
    const proc = await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: m.id, kind: 'INITIAL', membershipYear: FIXTURE_YEAR, ...applicationTracks('INITIAL', status) } });
    return { householdId: hh.id, orgMembershipId: m.id, processId: proc.id, leadId: lead.id };
}

/** The check review a lead's check started opened for the household. */
async function reviewOf(processId: number): Promise<number> {
    const app = await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: processId }, select: { orgMembership: { select: { householdId: true } } } });
    const review = await prisma.orgMembershipProcess.findFirstOrThrow({ where: { kind: 'PERSON_BG', requestedForHouseholdId: app.orgMembership!.householdId }, orderBy: { id: 'desc' } });
    return review.id;
}

const statusOf = async (id: number) => (await prisma.orgMembershipProcess.findUnique({ where: { id } }))?.status;
const membershipStatusOf = async (id: number) => (await prisma.orgMembership.findUnique({ where: { id } }))?.status;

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
        await prisma.emergencyContact.deleteMany({ where: { householdId: { in: ids } } });
        await prisma.person.deleteMany({ where: { householdId: { in: ids } } });
        await prisma.household.deleteMany({ where: { id: { in: ids } } });
    }
    await prisma.person.deleteMany({ where: { email: { contains: TAG } } });
    await prisma.volunteerDesignation.deleteMany({ where: { email: { contains: TAG } } });
}

/** A linked sign-in, which makes the person's address sign-in-verified. */
const linkSignIn = (personId: number) =>
    prisma.account.create({ data: { userId: personId, type: 'oauth', provider: 'google', providerAccountId: `${TAG}-${personId}` } });

const isVolunteerOf = async (id: number) => (await prisma.orgMembership.findUnique({ where: { id } }))?.isVolunteerFamily;

/**
 * Turn the fresh-check shortcut on. It needs BOTH halves of the policy — a recheck
 * window AND a membership-year boundary — since bgFreshThreshold treats either
 * being unset as "no policy, nothing is fresh". The boundary sits ~30 days out, so
 * the freshness threshold (boundary - 12 months) lands ~11 months back and a check
 * stamped today counts as fresh.
 */
async function setBgPolicy() {
    const data = { bgRecheckMonths: 12, orgMembershipYearBoundary: BOUNDARY };
    await prisma.boardSettings.upsert({ where: { id: 1 }, create: { id: 1, ...data }, update: data });
}

describe('background check is non-blocking', () => {
    let revA: number, revB: number, board: number;
    let restoreBoardSettings: () => Promise<void> = async () => {};

    beforeAll(async () => {
        await wipe();
        // BoardSettings (id=1) is a global singleton; remember what we change so the
        // auto-clear scenario doesn't pollute other suites' BoardSettings reads.
        restoreBoardSettings = await snapshotBoardSettings();
        // A recheck policy, so a lead the review clears qualifies the household.
        await setBgPolicy();
        await prisma.boardSettings.update({ where: { id: 1 }, data: { boardEmailAddress: `board-list-${TAG}@example.com` } });
        revA = await makeReviewer('RevA');
        revB = await makeReviewer('RevB');
        board = await makeBoardMember(); // certifies payments (Board only)
    });
    afterAll(async () => {
        await wipe();
        await restoreBoardSettings();
        await prisma.$disconnect();
    });

    it("contract + a lead's check started advance to PENDING_PAYMENT (not BG review) — payment unblocked", async () => {
        const { processId } = await makeApplicant('PENDING_EXTERNAL_ACTION');
        await markContractSigned(processId);
        expect(await statusOf(processId)).toBe('PENDING_EXTERNAL_ACTION'); // check not started yet
        await markLeadCheckStarted(processId);
        expect(await statusOf(processId)).toBe('PENDING_PAYMENT'); // payment available; review runs in parallel
    });

    it('pay before the check clears → holds at PENDING_BG_CLEARANCE, then 2 approvals activate', async () => {
        const { processId, orgMembershipId, householdId, leadId } = await makeApplicant('PENDING_EXTERNAL_ACTION');
        await markContractSigned(processId);
        await markLeadCheckStarted(processId);
        // Pay first.
        await certifyPaymentPlan(processId, board, { year: await yearOf(processId) });
        expect(await statusOf(processId)).toBe('PENDING_BG_CLEARANCE');
        expect(await membershipStatusOf(orgMembershipId)).toBe('NONE'); // NOT active without a valid check

        // Review clears in parallel; the 2nd approval converges to ACTIVE.
        await attest(revA, await reviewOf(processId), { result: 'APPROVE', subjectPersonIds: [leadId] });
        expect(await statusOf(processId)).toBe('PENDING_BG_CLEARANCE');
        await attest(revB, await reviewOf(processId), { result: 'APPROVE', subjectPersonIds: [leadId] });
        expect(await statusOf(processId)).toBe('ACTIVE');
        expect(await membershipStatusOf(orgMembershipId)).toBe('ACTIVE');
        // Guardians' lastBackgroundCheck stamped.
        const lead = await prisma.person.findUnique({ where: { id: leadId } });
        expect(lead?.lastBackgroundCheck).not.toBeNull();
        expect(householdId).toBeGreaterThan(0);
    });

    it('a payment keeps its year when the check clears later', async () => {
        const { processId, leadId } = await makeApplicant('PENDING_EXTERNAL_ACTION');
        await markContractSigned(processId);
        await markLeadCheckStarted(processId);
        await activateByProcessId(processId, `year-${processId}`, { appliesToYear: 2026 });
        expect(await statusOf(processId)).toBe('PENDING_BG_CLEARANCE');
        await attest(revA, await reviewOf(processId), { result: 'APPROVE', subjectPersonIds: [leadId] });
        await attest(revB, await reviewOf(processId), { result: 'APPROVE', subjectPersonIds: [leadId] });
        expect(await prisma.orgMembershipProcess.findUnique({ where: { id: processId } })).toMatchObject({ status: 'ACTIVE', appliesToYear: 2026 });
    });

    it('check clears before payment → stays PENDING_PAYMENT, then paying activates', async () => {
        const { processId, orgMembershipId, leadId } = await makeApplicant('PENDING_EXTERNAL_ACTION');
        await markContractSigned(processId);
        await markLeadCheckStarted(processId);
        await attest(revA, await reviewOf(processId), { result: 'APPROVE', subjectPersonIds: [leadId] });
        await attest(revB, await reviewOf(processId), { result: 'APPROVE', subjectPersonIds: [leadId] });
        expect(await statusOf(processId)).toBe('PENDING_PAYMENT'); // cleared, but unpaid → not active
        expect(await membershipStatusOf(orgMembershipId)).toBe('NONE');
        await certifyPaymentPlan(processId, board, { year: await yearOf(processId) });
        expect(await statusOf(processId)).toBe('ACTIVE');
        expect(await membershipStatusOf(orgMembershipId)).toBe('ACTIVE');
    });

    it('a deny that commits while certify waits on the household lock refuses the certify', async () => {
        const { processId, orgMembershipId } = await makeApplicant('PENDING_EXTERNAL_ACTION');
        await markContractSigned(processId);
        await markLeadCheckStarted(processId);
        expect(await statusOf(processId)).toBe('PENDING_PAYMENT');

        let certify!: Promise<unknown>;
        await holder.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT id FROM "OrgMembership" WHERE id = ${orgMembershipId} FOR UPDATE`;
            certify = certifyPaymentPlan(processId, board, { year: await yearOf(processId) }).catch((e: unknown) => e);
            // Let certify take the process lock and block on the household row.
            await new Promise((r) => setTimeout(r, 500));
            await tx.orgMembership.update({ where: { id: orgMembershipId }, data: { status: 'DENIED' } });
        });

        expect(await certify).toMatchObject({ code: 'wrong_phase' });
        expect(await statusOf(processId)).toBe('PENDING_PAYMENT');
        expect((await prisma.orgMembershipProcess.findUnique({ where: { id: processId } }))?.paidAt).toBeNull();
    });

    it('reject after payment → the application keeps waiting for the check, membership stays inactive', async () => {
        const { processId, orgMembershipId, leadId } = await makeApplicant('PENDING_EXTERNAL_ACTION');
        await markContractSigned(processId);
        await markLeadCheckStarted(processId);
        await certifyPaymentPlan(processId, board, { year: await yearOf(processId) }); // paid → PENDING_BG_CLEARANCE
        await attest(revA, await reviewOf(processId), { result: 'REJECT', note: 'concern', subjectPersonIds: [leadId] });
        expect(await statusOf(processId)).toBe('PENDING_BG_CLEARANCE');
        expect(await membershipStatusOf(orgMembershipId)).toBe('NONE');
    });

    it('payment on an application already held by a rejection → still recorded + board notified (no dropped money)', async () => {
        const { processId, orgMembershipId, leadId } = await makeApplicant('PENDING_EXTERNAL_ACTION');
        await markContractSigned(processId);
        await markLeadCheckStarted(processId);            // → PENDING_PAYMENT
        await attest(revA, await reviewOf(processId), { result: 'APPROVE', subjectPersonIds: [leadId] });
        await attest(revB, await reviewOf(processId), { result: 'REJECT', note: 'concern' });
        expect(await statusOf(processId)).toBe('PENDING_PAYMENT');
        await holdApplication(fixtureClient, processId, [await reviewOf(processId)]);
        expect(await statusOf(processId)).toBe('BLOCKED');

        (sendEmail as jest.Mock).mockClear();
        await activate(processId, { via: 'payment', shopifyOrderId: 'late-pay' }); // webhook lands after the reject

        const proc = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
        expect(proc?.status).toBe('BLOCKED');                 // not resurrected
        expect(proc?.paidAt).not.toBeNull();                  // payment recorded, not dropped
        expect(proc?.shopifyOrderId).toBe('late-pay');
        expect(await membershipStatusOf(orgMembershipId)).toBe('NONE');
        // The Board is alerted for a refund, through the email outbox.
        const alerts = { templateKey: 'board.paidReject', html: { contains: `#${processId})` } };
        expect(await prisma.emailOutbox.count({ where: { ...alerts, status: 'SENT' } })).toBe(1);

        // Webhook retry is idempotent: paidAt unchanged, no second alert.
        const firstPaidAt = proc?.paidAt?.getTime();
        (sendEmail as jest.Mock).mockClear();
        await activate(processId, { via: 'payment', shopifyOrderId: 'late-pay' });
        const proc2 = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
        expect(proc2?.paidAt?.getTime()).toBe(firstPaidAt);
        expect(sendEmail as jest.Mock).not.toHaveBeenCalled();
        expect(await prisma.emailOutbox.count({ where: alerts })).toBe(1);
        await prisma.emailOutbox.deleteMany({ where: alerts });
    });

    it('a still-valid prior check auto-clears at submit — no consent needed, pay activates directly', async () => {
        await setBgPolicy();
        const { processId, orgMembershipId, householdId } = await makeApplicant('PENDING_EXTERNAL_ACTION', { lastBackgroundCheck: new Date() });
        // Reset the process to INTAKE with the household fully filled so submitIntake passes validation.
        await fixtureClient.orgMembershipProcess.update({ where: { id: processId }, data: applicationTracks('INITIAL', 'INTAKE') });
        await prisma.household.update({ where: { id: householdId }, data: { line1: '123 Test St', city: 'Austin', state: 'TX', postalCode: '78701' } });
        await prisma.emergencyContact.create({ data: { householdId, name: 'Out Of House', phone: '555-555-1212', phoneDigits: '5555551212', priority: 0 } });
        const lead = await prisma.person.findFirst({ where: { householdId, isHouseholdLead: true } });

        await submitIntake(lead!.id);
        const proc = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
        expect(proc?.status).toBe('PENDING_EXTERNAL_ACTION');
        expect(proc?.bgClearedAt).not.toBeNull(); // auto-validated

        // Contract alone advances (no BG consent needed), and paying activates immediately.
        await markContractSigned(processId);
        expect(await statusOf(processId)).toBe('PENDING_PAYMENT');
        await certifyPaymentPlan(processId, board, { year: await yearOf(processId) }); // certifier must be outside the applicant household (conflict-of-interest guard)
        expect(await statusOf(processId)).toBe('ACTIVE');
        expect(await membershipStatusOf(orgMembershipId)).toBe('ACTIVE');
    });

    it('pre-designated volunteer family is flagged at PENDING_PAYMENT, before the check clears', async () => {
        const { processId, orgMembershipId, leadId } = await makeApplicant('PENDING_EXTERNAL_ACTION');
        const lead = await prisma.person.findUnique({ where: { id: leadId } });
        await linkSignIn(leadId);
        await prisma.volunteerDesignation.create({ data: { email: lead!.email! } });

        await markContractSigned(processId);
        await markLeadCheckStarted(processId); // → PENDING_PAYMENT; review not yet started
        expect(await statusOf(processId)).toBe('PENDING_PAYMENT');
        // The membership fee tier is read at PENDING_PAYMENT (ensurePaymentLink) — the
        // allowlist must already be applied here, not only at clearance, or a
        // pay-first volunteer family is charged the full membership fee.
        expect(await isVolunteerOf(orgMembershipId)).toBe(true);
    });

    it('marking a household uses up every designation of its address, each removal audited', async () => {
        const { processId, orgMembershipId, householdId, leadId } = await makeApplicant('PENDING_EXTERNAL_ACTION');
        const lead = await prisma.person.update({ where: { id: leadId }, data: { email: `usedup-${TAG}@gmail.com` } });
        await linkSignIn(leadId);
        const plain = await prisma.volunteerDesignation.create({ data: { email: lead.email! } });
        const variant = await prisma.volunteerDesignation.create({ data: { email: `used.up-${TAG}+vol@gmail.com` } });

        await markContractSigned(processId);
        await markLeadCheckStarted(processId);

        expect(await isVolunteerOf(orgMembershipId)).toBe(true);
        expect(await prisma.volunteerDesignation.count({ where: { id: { in: [plain.id, variant.id] } } })).toBe(0);
        const audits = await prisma.auditLog.findMany({ where: { tableName: 'VolunteerDesignation', action: 'DELETE', affectedEntityId: { in: [plain.id, variant.id] } } });
        expect(audits).toHaveLength(2);
        expect(audits.every((a) => a.secondaryAffectedEntity === householdId && a.actorSystem === 'system:membership-external-advance')).toBe(true);
    });

    it('fresh-check intake shortcut matches the designation allowlist', async () => {
        await setBgPolicy();
        const { processId, orgMembershipId, householdId, leadId } = await makeApplicant('PENDING_EXTERNAL_ACTION', { lastBackgroundCheck: new Date() });
        await fixtureClient.orgMembershipProcess.update({ where: { id: processId }, data: applicationTracks('INITIAL', 'INTAKE') });
        await prisma.household.update({ where: { id: householdId }, data: { line1: '123 Test St', city: 'Austin', state: 'TX', postalCode: '78701' } });
        await prisma.emergencyContact.create({ data: { householdId, name: 'Out Of House', phone: '555-555-1212', phoneDigits: '5555551212', priority: 0 } });
        const lead = await prisma.person.findUnique({ where: { id: leadId } });
        await linkSignIn(leadId);
        await prisma.volunteerDesignation.create({ data: { email: lead!.email! } });

        await submitIntake(leadId);

        // clearBackgroundCheck never runs this cycle (auto-cleared), so the
        // shortcut itself must have applied the designation.
        expect(await isVolunteerOf(orgMembershipId)).toBe(true);
    });

    it('renewal with a still-valid background check matches a designation added since the last cycle', async () => {
        await setBgPolicy();
        const { orgMembershipId, processId, leadId, leadEmail } = await makeFreshRenewal();
        await linkSignIn(leadId);
        await prisma.volunteerDesignation.create({ data: { email: leadEmail } });

        await beginRenewal(processId, leadId);
        expect(await statusOf(processId)).toBe('PENDING_EXTERNAL_ACTION');

        // The advance's PENDING_PAYMENT transition applies the allowlist — the membership fee
        // is read at payment, which opens once the fresh agreement is signed.
        await markContractSigned(processId);
        expect(await statusOf(processId)).toBe('PENDING_PAYMENT');
        expect(await isVolunteerOf(orgMembershipId)).toBe(true);
    });

    it('a mark the Board switched off stays off at the next renewal', async () => {
        await setBgPolicy();
        const { orgMembershipId, processId, leadId, leadEmail } = await makeFreshRenewal();
        await linkSignIn(leadId);
        await prisma.volunteerDesignation.create({ data: { email: leadEmail } });
        await beginRenewal(processId, leadId);
        await markContractSigned(processId);
        expect(await isVolunteerOf(orgMembershipId)).toBe(true);

        const { householdId } = await prisma.orgMembership.update({ where: { id: orgMembershipId }, data: { isVolunteerFamily: false } });
        // The pass every later move to payment runs.
        await prisma.$transaction((tx) => applyVolunteerFamilyStatus(tx, orgMembershipId, householdId, systemActor('system:membership-external-advance')));

        expect(await isVolunteerOf(orgMembershipId)).toBe(false);
    });

    describe('the Board removes a designated address', () => {
        /** An applicant with a sign-in-verified lead; `designate` lists the lead's address. */
        async function designatableApplicant() {
            const applicant = await makeApplicant('PENDING_EXTERNAL_ACTION');
            const lead = await prisma.person.findUniqueOrThrow({ where: { id: applicant.leadId } });
            await linkSignIn(applicant.leadId);
            const designate = () => prisma.volunteerDesignation.create({ data: { email: lead.email! } });
            return { ...applicant, designate };
        }

        async function boardRemoves(designationId: number) {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: board, isBoardMember: true } });
            const res = await DELETE_DESIGNATION(new Request(`http://localhost:4000/api/settings/membership/volunteer-designations?id=${designationId}`, { method: 'DELETE' }) as unknown as import('next/server').NextRequest);
            expect(res.status).toBe(200);
        }

        it('a household that reaches payment afterwards is not marked Volunteer Family', async () => {
            const { processId, orgMembershipId, designate } = await designatableApplicant();
            await boardRemoves((await designate()).id);

            await markContractSigned(processId);
            await markLeadCheckStarted(processId);

            expect(await statusOf(processId)).toBe('PENDING_PAYMENT');
            expect(await isVolunteerOf(orgMembershipId)).toBe(false);
        });

        it('a household already marked stays marked', async () => {
            const { processId, orgMembershipId, householdId, designate } = await designatableApplicant();
            await designate();
            await markContractSigned(processId);
            await markLeadCheckStarted(processId);
            expect(await isVolunteerOf(orgMembershipId)).toBe(true);

            // Marking used the designation up, so the address is listed again for the Board to remove.
            await boardRemoves((await designate()).id);
            expect(await isVolunteerOf(orgMembershipId)).toBe(true);

            // The pass every later move to payment runs.
            await prisma.$transaction((tx) => applyVolunteerFamilyStatus(tx, orgMembershipId, householdId, systemActor('system:membership-external-advance')));
            expect(await isVolunteerOf(orgMembershipId)).toBe(true);
        });
    });

    it('the advance opens payment while the review runs in parallel', async () => {
        const { processId } = await makeApplicant('PENDING_EXTERNAL_ACTION');

        await markContractSigned(processId);
        await markLeadCheckStarted(processId);
        expect(await statusOf(processId)).toBe('PENDING_PAYMENT');

        await certifyPaymentPlan(processId, board, { year: await yearOf(processId) });
        expect(await statusOf(processId)).toBe('PENDING_BG_CLEARANCE'); // paid first, check still open
    });

    it('a fresh check auto-clears at submit, asks for no new check, and signing opens payment', async () => {
        await setBgPolicy();
        const { processId, householdId, leadId } = await makeApplicant('PENDING_EXTERNAL_ACTION', { lastBackgroundCheck: new Date() });
        await fixtureClient.orgMembershipProcess.update({ where: { id: processId }, data: applicationTracks('INITIAL', 'INTAKE') });
        await prisma.household.update({
            where: { id: householdId },
            data: { line1: '123 Test St', city: 'Austin', state: 'TX', postalCode: '78701' },
        });
        await prisma.emergencyContact.create({ data: { householdId, name: 'Out Of House', phone: '555-555-1212', phoneDigits: '5555551212', priority: 0 } });

        await submitIntake(leadId);
        const proc = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
        expect(proc?.status).toBe('PENDING_EXTERNAL_ACTION');
        expect(proc?.bgClearedAt).not.toBeNull(); // still-valid check clears

        await markContractSigned(processId);
        expect(await statusOf(processId)).toBe('PENDING_PAYMENT');
        expect(await prisma.orgMembershipProcess.count({
            where: { kind: 'PERSON_BG', OR: [{ requestedForHouseholdId: householdId }, { subjectPerson: { householdId } }] },
        })).toBe(0);
    });

    it('fresh-check renewal opens payment on signature alone', async () => {
        await setBgPolicy();
        const { processId, leadId } = await makeFreshRenewal();

        await beginRenewal(processId, leadId);

        const proc = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
        expect(proc?.status).toBe('PENDING_EXTERNAL_ACTION');
        expect(proc?.bgClearedAt).not.toBeNull(); // still-valid check clears

        await markContractSigned(processId);
        expect(await statusOf(processId)).toBe('PENDING_PAYMENT');
    });

    it('conflict of interest: a certifier in the applicant household is blocked, Board/sysadmin flags or not', async () => {
        const { processId, leadId } = await makeApplicant('PENDING_EXTERNAL_ACTION');
        await markContractSigned(processId);
        await markLeadCheckStarted(processId);
        expect(await statusOf(processId)).toBe('PENDING_PAYMENT');

        // A household lead certifying their OWN membership = self-approval → forbidden.
        await expect(certifyPaymentPlan(processId, leadId, { year: await yearOf(processId) })).rejects.toMatchObject({ code: 'forbidden' });
        expect(await statusOf(processId)).toBe('PENDING_PAYMENT'); // unchanged — nothing certified

        // Promoting that same lead to sysadmin does not buy a way through: the guard
        // reads the household relationship, not the actor's roles.
        await prisma.person.update({ where: { id: leadId }, data: { isSysadmin: true, isBoardMember: true, roles: roleRows({ isSysadmin: true, isBoardMember: true }) } });
        await expect(certifyPaymentPlan(processId, leadId, { year: await yearOf(processId) })).rejects.toMatchObject({ code: 'forbidden' });
        expect(await statusOf(processId)).toBe('PENDING_PAYMENT');
    });

    it('conflict of interest: a board reset by the applicant household is refused, sysadmin flag or not', async () => {
        const { processId, leadId } = await makeApplicant('PENDING_EXTERNAL_ACTION');
        await markContractSigned(processId);
        await markLeadCheckStarted(processId);
        const reviewId = await reviewOf(processId);
        await attest(revA, reviewId, { result: 'REJECT', note: 'concern', subjectPersonIds: [leadId] }); // one reject → BLOCKED
        expect(await statusOf(reviewId)).toBe('BLOCKED');

        // A household lead wiping their OWN blocked check = self-dealing → forbidden.
        await prisma.person.update({ where: { id: leadId }, data: { isSysadmin: true, isBoardMember: true, roles: roleRows({ isSysadmin: true, isBoardMember: true }) } });
        await expect(boardResetReview(reviewId, leadId, { reason: 'start over' })).rejects.toMatchObject({ code: 'same_household_applicant' });
        expect(await statusOf(reviewId)).toBe('BLOCKED');
        expect(await prisma.backgroundCheckAttestation.count({ where: { processId: reviewId } })).toBe(1);
    });

    it('a second approval on a DENIED household is refused and changes nothing', async () => {
        const { processId, leadId, orgMembershipId } = await makeApplicant('PENDING_EXTERNAL_ACTION');
        await markContractSigned(processId);
        await markLeadCheckStarted(processId);
        await attest(revA, await reviewOf(processId), { result: 'APPROVE', subjectPersonIds: [leadId] });
        await fixtureClient.orgMembership.update({ where: { id: orgMembershipId }, data: { status: 'DENIED' } });

        const reviewId = await reviewOf(processId);
        await expect(attest(revB, reviewId, { result: 'APPROVE', subjectPersonIds: [leadId] })).rejects.toMatchObject({ code: 'wrong_phase' });
        const proc = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
        expect(proc?.status).toBe('PENDING_PAYMENT');
        expect(proc?.bgClearedAt).toBeNull();
        expect((await prisma.person.findUnique({ where: { id: leadId } }))?.lastBackgroundCheck).toBeNull();
        expect(await prisma.backgroundCheckAttestation.count({ where: { processId: reviewId } })).toBe(1);
        expect(await prisma.paymentException.count({ where: { kind: 'DENIED_HOUSEHOLD_ACTIVITY', processId: reviewId } })).toBe(0);
    });

    it('an approver moved into the applicant household before the second approval does not count', async () => {
        const { processId, leadId, householdId } = await makeApplicant('PENDING_EXTERNAL_ACTION');
        await markContractSigned(processId);
        await markLeadCheckStarted(processId);
        const moved = await makeReviewer('RevMoved');
        await attest(moved, await reviewOf(processId), { result: 'APPROVE', subjectPersonIds: [leadId] });
        await fixtureClient.person.update({ where: { id: moved }, data: { householdId, isHouseholdLead: false } });

        await expect(attest(revB, await reviewOf(processId), { result: 'APPROVE', subjectPersonIds: [leadId] })).rejects.toMatchObject({ code: 'same_household_reviewer' });
        const proc = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
        expect(proc?.bgClearedAt).toBeNull();
        expect(await prisma.backgroundCheckAttestation.count({ where: { processId: await reviewOf(processId) } })).toBe(1);
    });

    it('board reset is refused on a DENIED household', async () => {
        const { processId, orgMembershipId, leadId } = await makeApplicant('PENDING_EXTERNAL_ACTION');
        await markContractSigned(processId);
        await markLeadCheckStarted(processId);
        const reviewId = await reviewOf(processId);
        await attest(revA, reviewId, { result: 'REJECT', note: 'concern', subjectPersonIds: [leadId] });
        await fixtureClient.orgMembership.update({ where: { id: orgMembershipId }, data: { status: 'DENIED' } });

        await expect(boardResetReview(reviewId, revB, { reason: 'start over' })).rejects.toMatchObject({ code: 'wrong_phase', message: expect.stringContaining('denied') });
        expect(await statusOf(reviewId)).toBe('BLOCKED');
        expect(await prisma.backgroundCheckAttestation.count({ where: { processId: reviewId } })).toBe(1);

        // A review still waiting on its second approval is refused the same way.
        const open = await makeApplicant('PENDING_EXTERNAL_ACTION');
        await markContractSigned(open.processId);
        await markLeadCheckStarted(open.processId);
        await attest(revA, await reviewOf(open.processId), { result: 'APPROVE', subjectPersonIds: [open.leadId] });
        await fixtureClient.orgMembership.update({ where: { id: open.orgMembershipId }, data: { status: 'DENIED' } });
        await expect(boardResetReview(await reviewOf(open.processId), revB, { reason: 'start over' })).rejects.toMatchObject({ code: 'wrong_phase', message: expect.stringContaining('denied') });
        expect(await prisma.backgroundCheckAttestation.count({ where: { processId: await reviewOf(open.processId) } })).toBe(1);
    });

    describe('a named review follows its person once they move out of a household later denied', () => {
        /** A lead's review rejected, the lead moved to a new household, and the household that asked for it denied. */
        async function rejectedMovedDenied() {
            const { processId, orgMembershipId, leadId } = await makeApplicant('PENDING_EXTERNAL_ACTION');
            await markContractSigned(processId);
            await markLeadCheckStarted(processId);
            const reviewId = await reviewOf(processId);
            await attest(revA, reviewId, { result: 'REJECT', note: 'concern', subjectPersonIds: [leadId] });
            const elsewhere = await prisma.household.create({ data: { name: `Moved ${TAG} ${Math.random()}` } });
            await fixtureClient.person.update({ where: { id: leadId }, data: { householdId: elsewhere.id } });
            await fixtureClient.orgMembership.update({ where: { id: orgMembershipId }, data: { status: 'DENIED' } });
            return { reviewId, leadId };
        }

        it('the Board may reset it', async () => {
            const { reviewId } = await rejectedMovedDenied();
            await boardResetReview(reviewId, board, { reason: 'start over' });
            expect(await prisma.backgroundCheckAttestation.count({ where: { processId: reviewId } })).toBe(0);
        });

        it('a wrong-person reset is refused: it would leave an unnamed review for the denied household', async () => {
            const { reviewId, leadId } = await rejectedMovedDenied();
            await expect(boardResetReview(reviewId, board, { reason: 'wrong lead', wrongPerson: true })).rejects.toMatchObject({ code: 'wrong_phase', message: expect.stringContaining('denied') });
            expect((await prisma.orgMembershipProcess.findUnique({ where: { id: reviewId } }))?.subjectPersonId).toBe(leadId);
        });

        it('the rejector may switch to approve, and a second approval clears the person', async () => {
            const { reviewId, leadId } = await rejectedMovedDenied();
            await expect(attest(revA, reviewId, { result: 'APPROVE' })).resolves.toMatchObject({ approvals: 1 });
            await attest(revB, reviewId, { result: 'APPROVE', subjectPersonIds: [leadId] });
            expect((await prisma.person.findUnique({ where: { id: leadId } }))?.lastBackgroundCheck).not.toBeNull();
        });

        it('the Board may close it as opened for the wrong person, and reopen it', async () => {
            const { reviewId } = await rejectedMovedDenied();
            await expect(boardResetReview(reviewId, board, { reason: 'wrong lead', closeAsWrongPerson: true })).resolves.toEqual({ status: 'ARCHIVED' });
            await expect(boardReopenWrongPersonClose(reviewId, board, 'right lead after all')).resolves.toEqual({ status: 'BLOCKED' });
        });
    });

    it('board reset is refused on a review naming nobody that a DENIED household asked for', async () => {
        const { householdId, orgMembershipId } = await makeApplicant('PENDING_EXTERNAL_ACTION');
        const review = await fixtureClient.orgMembershipProcess.create({
            data: { kind: 'PERSON_BG', ...applicationTracks('PERSON_BG', 'PENDING_BG_REVIEW'), requestedForHouseholdId: householdId, bgConsentAt: new Date() },
        });
        await fixtureClient.orgMembership.update({ where: { id: orgMembershipId }, data: { status: 'DENIED' } });

        await expect(boardResetReview(review.id, revB, { reason: 'start over' })).rejects.toMatchObject({ code: 'wrong_phase', message: expect.stringContaining('denied') });
    });

    // Board ruling B5/B25, 2026-10-27: the rejector may change their answer to approve,
    // which resets the check and ignores their earlier decisions.
    describe('the rejector changes their answer to approve', () => {
        it('wipes every attestation, returns the review to waiting, and counts as approval 1 of 2', async () => {
            const { processId, leadId } = await makeApplicant('PENDING_EXTERNAL_ACTION');
            await markContractSigned(processId);
            await markLeadCheckStarted(processId);
            const reviewId = await reviewOf(processId);
            const earlier = await makeReviewer('RevEarlier');
            await attest(earlier, reviewId, { result: 'APPROVE', subjectPersonIds: [leadId] });
            await attest(revA, reviewId, { result: 'REJECT', note: 'concern' });
            expect(await statusOf(reviewId)).toBe('BLOCKED');
            expect(await statusOf(processId)).toBe('PENDING_PAYMENT');

            const out = await attest(revA, reviewId, { result: 'APPROVE' });
            expect(out).toEqual({ status: 'PENDING_BG_REVIEW', approvals: 1 });
            expect(await statusOf(processId)).toBe('PENDING_PAYMENT');
            const rows = await prisma.backgroundCheckAttestation.findMany({ where: { processId: reviewId } });
            expect(rows).toEqual([expect.objectContaining({ reviewerId: revA, result: 'APPROVE', subjectPersonId: leadId })]);
            expect((await prisma.orgMembershipProcess.findUnique({ where: { id: processId } }))?.bgClearedAt).toBeNull();
            expect((await prisma.person.findUnique({ where: { id: leadId } }))?.lastBackgroundCheck).toBeNull();

            // The discarded decisions live on only in the audit row.
            const audit = await prisma.auditLog.findFirst({ where: { tableName: 'OrgMembershipProcess', affectedEntityId: reviewId }, orderBy: { id: 'desc' } });
            expect(normalizeAuditData(audit?.newData)).toEqual(expect.objectContaining({ action: 'rejector changed to approve', status: 'PENDING_BG_REVIEW' }));
            expect((normalizeAuditData(audit?.oldData) as { attestations: unknown[] }).attestations).toHaveLength(2);

            // The earlier approval no longer counts: its reviewer approves afresh, and that second person clears it.
            await attest(earlier, reviewId, { result: 'APPROVE' });
            expect((await prisma.orgMembershipProcess.findUnique({ where: { id: processId } }))?.bgClearedAt).not.toBeNull();
        });

        it('never lets the rejector clear the check alone', async () => {
            const { processId, leadId } = await makeApplicant('PENDING_EXTERNAL_ACTION');
            await markContractSigned(processId);
            await markLeadCheckStarted(processId);
            const reviewId = await reviewOf(processId);
            await attest(revA, reviewId, { result: 'REJECT', note: 'concern', subjectPersonIds: [leadId] });
            await attest(revA, reviewId, { result: 'APPROVE' });

            await expect(attest(revA, reviewId, { result: 'APPROVE' })).rejects.toMatchObject({ code: 'already_attested' });
            const proc = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
            expect(proc?.status).toBe('PENDING_PAYMENT');
            expect(proc?.bgClearedAt).toBeNull();
        });

        it('is the rejector\'s alone: anyone else approving splits the review, which waits for the Board', async () => {
            const { processId, leadId } = await makeApplicant('PENDING_EXTERNAL_ACTION');
            await markContractSigned(processId);
            await markLeadCheckStarted(processId);
            const reviewId = await reviewOf(processId);
            await attest(revA, reviewId, { result: 'REJECT', note: 'concern', subjectPersonIds: [leadId] });

            await expect(attest(revB, reviewId, { result: 'APPROVE' })).resolves.toEqual({ status: 'BLOCKED' });
            expect(await statusOf(reviewId)).toBe('BLOCKED');
            expect(await prisma.backgroundCheckAttestation.count({ where: { processId: reviewId } })).toBe(2);
        });

        it('keeps the named adult, and is refused on a denied household', async () => {
            const { processId, leadId, orgMembershipId } = await makeApplicant('PENDING_EXTERNAL_ACTION');
            await markContractSigned(processId);
            await markLeadCheckStarted(processId);
            const reviewId = await reviewOf(processId);
            await attest(revA, reviewId, { result: 'REJECT', note: 'concern', subjectPersonIds: [leadId] });

            await expect(attest(revA, reviewId, { result: 'APPROVE', subjectPersonIds: [revB] })).rejects.toMatchObject({ code: 'invalid_subject' });
            await fixtureClient.orgMembership.update({ where: { id: orgMembershipId }, data: { status: 'DENIED' } });
            await expect(attest(revA, reviewId, { result: 'APPROVE' })).rejects.toMatchObject({ code: 'wrong_phase', message: expect.stringContaining('denied') });
            expect(await statusOf(reviewId)).toBe('BLOCKED');
            expect(await prisma.backgroundCheckAttestation.count({ where: { processId: reviewId } })).toBe(1);
        });
    });

    it('reset returns a still-open review to neutral (the misclicked approval), but not a cleared one', async () => {
        const { processId, leadId } = await makeApplicant('PENDING_EXTERNAL_ACTION');
        await markContractSigned(processId);
        await markLeadCheckStarted(processId);
        const reviewId = await reviewOf(processId);
        await attest(revA, reviewId, { result: 'APPROVE', subjectPersonIds: [leadId] }); // 1 of 2 — review still open
        expect(await statusOf(processId)).toBe('PENDING_PAYMENT');

        // The review never left its phase, so the reset only drops the attestations.
        await boardResetReview(reviewId, revB, { reason: 'misclick' });
        expect(await statusOf(processId)).toBe('PENDING_PAYMENT');
        expect(await prisma.backgroundCheckAttestation.count({ where: { processId: reviewId } })).toBe(0);
        const audits = await prisma.auditLog.findMany({ where: { tableName: 'OrgMembershipProcess', affectedEntityId: reviewId } });
        expect(audits.map((a) => normalizeAuditData(a.newData)).some((d) => (d as { action?: string }).action === 'board reset')).toBe(true);

        // The withdrawn approval is genuinely gone: the same reviewer may attest again,
        // and it takes two more approvals to clear.
        await attest(revA, reviewId, { result: 'APPROVE' });
        expect((await prisma.orgMembershipProcess.findUnique({ where: { id: processId } }))?.bgClearedAt).toBeNull(); // 1 of 2 again
        await attest(revB, reviewId, { result: 'APPROVE' });
        const cleared = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
        expect(cleared?.bgClearedAt).not.toBeNull();

        // Past clearance the side effects have already fanned out — reset is refused.
        await expect(boardResetReview(reviewId, revB, { reason: 'too late' })).rejects.toMatchObject({ code: 'wrong_phase' });
        expect(await prisma.backgroundCheckAttestation.count({ where: { processId: reviewId } })).toBe(2);
    });

    it('renewal with a still-valid background check: bgClearedAt stamped, signature opens payment, paying activates (not stuck)', async () => {
        await setBgPolicy();
        const { orgMembershipId, processId, leadId } = await makeFreshRenewal();
        await beginRenewal(processId, leadId);
        const proc = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
        expect(proc?.status).toBe('PENDING_EXTERNAL_ACTION');
        expect(proc?.bgClearedAt).not.toBeNull(); // null leaves a paid renewal stuck forever
        await markContractSigned(processId);
        expect(await statusOf(processId)).toBe('PENDING_PAYMENT');
        await activate(processId, { via: 'payment', shopifyOrderId: 'renew-pay' });
        expect(await statusOf(processId)).toBe('ACTIVE');
        const paid = await prisma.orgMembershipProcess.findUnique({ where: { id: processId }, select: { appliesToYear: true, membershipYear: true } });
        expect(paid?.appliesToYear).toBe(paid?.membershipYear);
        expect(paid?.appliesToYear).not.toBeNull();
        expect(await membershipStatusOf(orgMembershipId)).toBe('ACTIVE');
    });

    it('paying twice is idempotent (one activation)', async () => {
        const { processId, leadId } = await makeApplicant('PENDING_EXTERNAL_ACTION');
        await markContractSigned(processId);
        await markLeadCheckStarted(processId);
        await attest(revA, await reviewOf(processId), { result: 'APPROVE', subjectPersonIds: [leadId] });
        await attest(revB, await reviewOf(processId), { result: 'APPROVE', subjectPersonIds: [leadId] }); // cleared, PENDING_PAYMENT
        // The idempotent payment path is the Shopify webhook (activate), which a
        // retry hits twice; the deliberate board certify rejects a non-payment phase.
        await activate(processId, { via: 'payment', shopifyOrderId: 'pay-1' }); // ACTIVE
        await activate(processId, { via: 'payment', shopifyOrderId: 'pay-2' }); // retry — no-op
        expect(await statusOf(processId)).toBe('ACTIVE');
        const audits = await prisma.auditLog.findMany({ where: { tableName: 'OrgMembershipProcess', affectedEntityId: processId }, select: { newData: true } });
        const activations = audits.filter((a) => JSON.stringify(normalizeAuditData(a.newData)).includes('"status":"ACTIVE"')).length;
        expect(activations).toBe(1);
    });

    it('a stray payment for a process not awaiting payment is ignored (no state corruption)', async () => {
        const { processId } = await makeApplicant('PENDING_EXTERNAL_ACTION'); // no checkout link exists for this phase
        await activate(processId, { via: 'payment', shopifyOrderId: 'stray' });
        const proc = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
        expect(proc?.status).toBe('PENDING_EXTERNAL_ACTION');
        expect(proc?.paidAt).toBeNull();
    });

    it('markContractSigned on a non-existent process and markCheckStarted on a non-existent person throw not_found', async () => {
        await expect(markContractSigned(999999999)).rejects.toMatchObject({ code: 'not_found' });
        await expect(markCheckStarted(999999999, board)).rejects.toMatchObject({ code: 'not_found' });
    });
});
