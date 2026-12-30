/**
 * @jest-environment node
 */
/**
 * The Board cancels a household agreement signature it recorded by hand: what the
 * signature set off is undone, the household can sign again, each refusal changes
 * nothing, and of a cancel and a payment only one takes effect.
 */
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { snapshotBoardSettings } from '@/test-helpers/boardSettings';
import { deleteMembershipsWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';
import { applicationTracks } from '@/test-helpers/applicationTracks';
import { roleRows } from '@/lib/dev/fixtureRoles';
import { normalizeAuditData } from '@/lib/auditPayload';
import { startIntake, submitIntake } from '@/lib/membership/intake';
import { markCheckStarted } from '@/lib/membership/checkStarted';
import { getOrCreateContractSigningUrl, markContractSigned, setZohoEnvelope } from '@/lib/membership/external';
import { cancelBoardSignature } from '@/lib/membership/cancelSignature';
import { householdYear } from '@/lib/membership/lifecycle';
import { activateByProcessId } from '@/lib/membership/payment';
import { openPlanRequest } from '@/lib/membership/paymentRows';
import { archiveApplication } from '@/lib/membership/archive';
import { zohoSign } from '@/lib/membership/contract/zohoProvider';
import { POST } from '@/app/api/membership-ops/applications/external/route';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/email', () => ({
    sendEmail: jest.fn().mockResolvedValue(true),
    runPaced: (tasks: Array<() => Promise<unknown>>) => Promise.all(tasks.map((t) => t())),
}));
jest.mock('@/lib/finance/reconcile/liveOrder', () => ({
    recordUnreportedReversal: jest.fn().mockResolvedValue(undefined),
    recordUnreportedReversalOnProcess: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('@/lib/membership/contract/zohoProvider', () => ({
    zohoSign: {
        getAccessToken: jest.fn(),
        createRequest: jest.fn(),
        submitRequest: jest.fn(),
        getEmbeddedSignUrl: jest.fn(),
        getRequestStatus: jest.fn(),
        recallRequest: jest.fn(),
    },
}));

const zoho = jest.mocked(zohoSign);
const mockSession = jest.requireMock<{ getServerSession: jest.Mock }>('next-auth/next').getServerSession;
const TAG = 'cancel-signature-test';

let seq = 0;
let boardId: number;
let restoreBoardSettings: () => Promise<void> = async () => {};

async function person(label: string, data: { householdId?: number; isBoardMember?: boolean; isSysadmin?: boolean } = {}): Promise<number> {
    const { householdId, isBoardMember = false, isSysadmin = false } = data;
    const n = seq++;
    const created = await fixtureClient.person.create({
        data: {
            email: `${label}-${n}-${TAG}@example.com`, name: label, isDeclaredAdult: true, isBoardMember, isSysadmin,
            roles: roleRows({ isBoardMember, isSysadmin }),
            ...(householdId === undefined ? { isHouseholdLead: true, household: { create: { name: `${label} ${n} ${TAG}` } } } : { householdId }),
        },
    });
    return created.id;
}

/** An applicant household with its application at the agreement step. */
async function applicant() {
    const n = seq++;
    const household = await prisma.household.create({
        data: { name: `Family ${n} ${TAG}`, line1: '123 Test St', city: 'Austin', state: 'TX', postalCode: '78701' },
    });
    const lead = await fixtureClient.person.create({
        data: { email: `lead-${n}-${TAG}@example.com`, name: 'Lead Parent', isDeclaredAdult: true, isHouseholdLead: true, householdId: household.id },
    });
    await prisma.emergencyContact.create({ data: { householdId: household.id, name: 'Out Of House', phone: '555-555-1212', phoneDigits: '5555551212', priority: 0 } });
    const membership = await fixtureClient.orgMembership.create({ data: { memberSince: new Date('2026-01-01'), householdId: household.id, status: 'NONE' } });
    const { id: app } = await startIntake(lead.id);
    await submitIntake(lead.id);
    return { app, householdId: household.id, orgMembershipId: membership.id, leadId: lead.id };
}

/** An applicant whose signature the Board recorded by hand, waiting to pay. */
async function awaitingPayment() {
    const family = await applicant();
    await markCheckStarted(family.leadId, family.leadId);
    await markContractSigned(family.app, boardId, true);
    expect(await row(family.app)).toMatchObject({ status: 'PENDING_PAYMENT', signatureSource: 'BOARD_RECORDED' });
    return family;
}

const row = (id: number) => prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id }, include: { signingRequest: true } });

async function pay(app: number) {
    const year = householdYear(await row(app));
    return activateByProcessId(app, `${TAG}-order-${app}`, { appliesToYear: year });
}

/** The cancel is refused with `message` and the application is left exactly as it was. */
async function expectRefused(app: number, message: RegExp) {
    const before = await row(app);
    await expect(cancelBoardSignature(app, boardId, 'wrong family')).rejects.toMatchObject({ code: 'wrong_phase', message: expect.stringMatching(message) });
    expect(await row(app)).toEqual(before);
}

async function wipe() {
    const ids = (await prisma.household.findMany({ where: { name: { contains: TAG } }, select: { id: true } })).map((h) => h.id);
    const people = (await prisma.person.findMany({ where: { householdId: { in: ids } }, select: { id: true } })).map((p) => p.id);
    const processes = await prisma.orgMembershipProcess.findMany({
        where: { OR: [{ orgMembership: { householdId: { in: ids } } }, { requestedForHouseholdId: { in: ids } }, { subjectPersonId: { in: people } }] },
        select: { id: true, signingRequestId: true },
    });
    const processIds = processes.map((p) => p.id);
    const requestIds = [...processIds, ...processes.flatMap((p) => (p.signingRequestId === null ? [] : [p.signingRequestId]))];
    await deleteProcessesWithDependents(fixtureClient, { where: { id: { in: processIds } } });
    await prisma.signingRequest.deleteMany({ where: { id: { in: requestIds } } });
    await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: ids } });
    await prisma.emergencyContact.deleteMany({ where: { householdId: { in: ids } } });
    await prisma.personRole.deleteMany({ where: { personId: { in: people } } });
    await prisma.person.deleteMany({ where: { id: { in: people } } });
    await prisma.household.deleteMany({ where: { id: { in: ids } } });
}

beforeAll(async () => {
    restoreBoardSettings = await snapshotBoardSettings();
});
beforeEach(async () => {
    await wipe();
    const settings = { bgRecheckMonths: 12, orgMembershipYearBoundary: new Date(Date.now() + 30 * 86400_000) };
    await prisma.boardSettings.upsert({ where: { id: 1 }, create: { id: 1, ...settings }, update: settings });
    jest.clearAllMocks();
    zoho.recallRequest.mockReset().mockResolvedValue(undefined);
    zoho.getAccessToken.mockResolvedValue('token');
    zoho.getEmbeddedSignUrl.mockResolvedValue('https://sign.example/embed');
    zoho.getRequestStatus.mockResolvedValue('in_progress');
    boardId = await person('Board', { isBoardMember: true });
});
afterAll(async () => {
    await wipe();
    await restoreBoardSettings();
    await prisma.$disconnect();
});

describe('cancelling a signature the Board recorded', () => {
    it('returns the application to the agreement step, and the household can sign again', async () => {
        const { app, householdId, leadId } = await applicant();
        await markCheckStarted(leadId, leadId);
        await setZohoEnvelope(app, `${TAG}-env-old`, boardId);
        await markContractSigned(app, boardId, true);
        const year = householdYear(await row(app));
        await prisma.$transaction(async (tx) => {
            await tx.orgMembershipProcess.update({ where: { id: app }, data: { isPaymentPlanRequested: true, paymentPlanYear: year } });
            await openPlanRequest(tx, { processId: app, kind: null, year, requestedById: leadId, requestedAt: new Date() });
        });

        await cancelBoardSignature(app, boardId, 'recorded for the wrong family');

        const unsigned = { contractSignedAt: null, signatureSource: null, agreementVersion: null, agreementSha256: null, zohoEnvelopeId: null, zohoActionId: null };
        const after = await row(app);
        expect(after).toMatchObject({ ...unsigned, status: 'PENDING_EXTERNAL_ACTION', derivedStatus: 'PENDING_EXTERNAL_ACTION', zohoSignerPersonId: null, isPaymentPlanRequested: false });
        expect(after.signingRequest).toMatchObject({ ...unsigned, status: 'PENDING_EXTERNAL_ACTION', signedById: null, claimedById: null });
        expect(zoho.recallRequest).toHaveBeenCalledWith('token', `${TAG}-env-old`);
        expect(await prisma.paymentPlanRequest.findMany({ where: { processId: app }, select: { outcome: true, decidedById: true } }))
            .toEqual([{ outcome: 'WITHDRAWN', decidedById: boardId }]);
        const audit = await prisma.auditLog.findFirstOrThrow({ where: { tableName: 'OrgMembershipProcess', affectedEntityId: app }, orderBy: { id: 'desc' } });
        expect(audit).toMatchObject({ actorId: boardId, secondaryAffectedEntity: householdId });
        expect(normalizeAuditData(audit.oldData)).toMatchObject({ status: 'PENDING_PAYMENT', signatureSource: 'BOARD_RECORDED', zohoEnvelopeId: `${TAG}-env-old` });
        expect(normalizeAuditData(audit.newData)).toMatchObject({ status: 'PENDING_EXTERNAL_ACTION', reason: 'recorded for the wrong family', isPaymentPlanRequested: false });

        await setZohoEnvelope(app, `${TAG}-env-new`, boardId);
        await markContractSigned(app);
        const signedAgain = await row(app);
        expect(signedAgain).toMatchObject({ status: 'PENDING_PAYMENT', zohoEnvelopeId: `${TAG}-env-new` });
        expect(signedAgain.contractSignedAt).not.toBeNull();
        expect((await pay(app)).outcome).toBe('held');
    });

    it('lets a lead open a fresh signing request afterwards', async () => {
        const { app, leadId } = await awaitingPayment();
        await cancelBoardSignature(app, boardId, 'wrong family');

        zoho.createRequest.mockResolvedValueOnce({ requestId: `${TAG}-env-fresh`, actionId: 'action-1', documentId: 'doc-1' });
        await getOrCreateContractSigningUrl(leadId);

        expect(await row(app)).toMatchObject({ zohoEnvelopeId: `${TAG}-env-fresh`, zohoSignerPersonId: leadId, contractSignedAt: null });
    });

    it('keeps a blocked application blocked, unsigned', async () => {
        const { app } = await awaitingPayment();
        await fixtureClient.orgMembershipProcess.update({ where: { id: app }, data: { status: 'BLOCKED', checkGate: 'BLOCKED' } });
        await cancelBoardSignature(app, boardId, 'wrong family');
        expect(await row(app)).toMatchObject({ status: 'BLOCKED', contractSignedAt: null, signatureSource: null });
    });

    it('leaves closed the re-sign the signature closed, since the application collects it', async () => {
        const { app, orgMembershipId } = await applicant();
        const resign = await fixtureClient.orgMembershipProcess.create({
            data: { kind: 'MEMBERSHIP_RESIGN', orgMembershipId, membershipYear: householdYear(await row(app)), ...applicationTracks('MEMBERSHIP_RESIGN', 'PENDING_EXTERNAL_ACTION') },
        });
        await markContractSigned(app, boardId, true);
        expect((await row(resign.id)).status).toBe('ARCHIVED');

        await cancelBoardSignature(app, boardId, 'wrong family');
        expect(await row(app)).toMatchObject({ status: 'PENDING_EXTERNAL_ACTION', contractSignedAt: null });
        expect((await row(resign.id)).status).toBe('ARCHIVED');
    });
});

describe('refusals', () => {
    it('refuses once the household has paid', async () => {
        const { app } = await awaitingPayment();
        expect((await pay(app)).outcome).toBe('held');
        await expectRefused(app, /already paid/);
    });

    it('refuses a signature made through the e-signature service', async () => {
        const { app, leadId } = await applicant();
        await markCheckStarted(leadId, leadId);
        await prisma.orgMembershipProcess.update({ where: { id: app }, data: { zohoEnvelopeId: `${TAG}-env-esign`, signatureSource: 'ZOHO' } });
        await markContractSigned(app);
        await expectRefused(app, /recorded by hand/);
        expect(zoho.recallRequest).not.toHaveBeenCalled();
    });

    it('refuses when the household also signed the request sent before the Board recorded it', async () => {
        const { app } = await applicant();
        await setZohoEnvelope(app, `${TAG}-env-signed`, boardId);
        await markContractSigned(app, boardId, true);
        zoho.recallRequest.mockRejectedValue(new Error('already completed'));
        zoho.getRequestStatus.mockResolvedValue('completed');
        await expectRefused(app, /also signed/);
    });

    it('refuses a denied household', async () => {
        const { app, orgMembershipId } = await awaitingPayment();
        await fixtureClient.orgMembership.update({ where: { id: orgMembershipId }, data: { status: 'DENIED' } });
        await expectRefused(app, /denied/);
    });

    it('refuses a closed application', async () => {
        const { app } = await awaitingPayment();
        await archiveApplication(app, boardId);
        await expectRefused(app, /closed/);
    });

    it('refuses a second cancel', async () => {
        const { app } = await awaitingPayment();
        await cancelBoardSignature(app, boardId, 'wrong family');
        await expectRefused(app, /isn't signed/);
    });

    describe('on the route', () => {
        const post = async (actorId: number, flags: { isBoardMember: boolean; isSysadmin: boolean }, body: Record<string, unknown>) => {
            const { householdId } = await prisma.person.findUniqueOrThrow({ where: { id: actorId }, select: { householdId: true } });
            mockSession.mockResolvedValue({ user: { id: actorId, householdId, ...flags } });
            const req = new Request('http://localhost:4000/api/membership-ops/applications/external', { method: 'POST', body: JSON.stringify({ action: 'cancel-signature', ...body }) });
            return POST(req as unknown as Parameters<typeof POST>[0]);
        };
        const BOARD = { isBoardMember: true, isSysadmin: false };

        it("refuses a Board member of that household, a sysadmin off the Board, and a missing reason; then cancels", async () => {
            const { app, householdId } = await awaitingPayment();
            const insider = await person('Insider', { householdId, isBoardMember: true });
            const sysadmin = await person('Sysadmin', { isSysadmin: true });

            expect((await post(insider, BOARD, { processId: app, reason: 'mine' })).status).toBe(403);
            expect((await post(sysadmin, { isBoardMember: false, isSysadmin: true }, { processId: app, reason: 'help' })).status).toBe(403);
            expect((await post(boardId, BOARD, { processId: app, reason: '  ' })).status).toBe(400);
            expect(await row(app)).toMatchObject({ status: 'PENDING_PAYMENT', signatureSource: 'BOARD_RECORDED' });

            expect((await post(boardId, BOARD, { processId: app, reason: 'wrong family' })).status).toBe(200);
            expect(await row(app)).toMatchObject({ status: 'PENDING_EXTERNAL_ACTION', contractSignedAt: null });

            const refused = await post(boardId, BOARD, { processId: app, reason: 'again' });
            expect(refused.status).toBe(400);
            expect(await refused.json()).toMatchObject({ error: expect.stringMatching(/isn't signed/) });
        });
    });
});

describe('a cancel and a payment', () => {
    it('a payment that lands after the cancel records nothing', async () => {
        const { app } = await awaitingPayment();
        await cancelBoardSignature(app, boardId, 'wrong family');
        expect((await pay(app)).outcome).toBe('nothing_due');
        expect(await row(app)).toMatchObject({ status: 'PENDING_EXTERNAL_ACTION', paidAt: null, contractSignedAt: null });
    });

    it('a payment that lands between the first check and the locks wins', async () => {
        const { app, leadId } = await applicant();
        await markCheckStarted(leadId, leadId);
        await setZohoEnvelope(app, `${TAG}-env-race`, boardId);
        await markContractSigned(app, boardId, true);
        zoho.recallRequest.mockImplementation(async () => { await pay(app); });

        await expect(cancelBoardSignature(app, boardId, 'wrong family')).rejects.toMatchObject({ message: expect.stringMatching(/already paid/) });
        const paid = await row(app);
        expect(paid).toMatchObject({ status: 'PENDING_BG_CLEARANCE', signatureSource: 'BOARD_RECORDED' });
        expect(paid.paidAt).not.toBeNull();
        expect(paid.contractSignedAt).not.toBeNull();
    });

    it('arriving together, exactly one takes effect', async () => {
        for (let i = 0; i < 5; i++) {
            const { app } = await awaitingPayment();
            const [cancelled, payment] = await Promise.allSettled([cancelBoardSignature(app, boardId, 'wrong family'), pay(app)]);
            if (payment.status !== 'fulfilled') throw payment.reason;
            const after = await row(app);
            if (cancelled.status === 'fulfilled') {
                expect(payment.value.outcome).toBe('nothing_due');
                expect(after).toMatchObject({ status: 'PENDING_EXTERNAL_ACTION', paidAt: null, contractSignedAt: null });
            } else {
                expect(cancelled.reason).toMatchObject({ code: 'wrong_phase', message: expect.stringMatching(/already paid/) });
                expect(payment.value.outcome).toBe('held');
                expect(after.paidAt).not.toBeNull();
                expect(after.contractSignedAt).not.toBeNull();
            }
        }
    });
});
