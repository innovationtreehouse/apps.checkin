/**
 * @jest-environment node
 */
/**
 * A signature that lands while an application is closed: the webhook cannot match a
 * closed application, so reopening and "Resume signing" ask Zoho for it instead. On a
 * denied household nothing is recorded and the board is told.
 *
 * Zoho is mocked; none of this has run against real Zoho.
 */

import { archiveApplication, closeHouseholdApplications, lockOpenApplications, unarchiveApplication } from '@/lib/membership/archive';
import { HOUSEHOLD } from '@/lib/membership/householdStatus';
import { apply } from '@/lib/lifecycle/machine';
import { recordRefund } from '@/lib/membership/refund';
import { findProcessByEnvelope, getOrCreateContractSigningUrl, markContractSigned, raiseDeniedClosedSignature } from '@/lib/membership/external';
import { SYSTEM_ACTOR, personActor } from '@/lib/auditActor';
import { normalizeAuditData } from '@/lib/auditPayload';
import { createRequest, getEmbeddedSignUrl, getRequestStatus } from '@/lib/membership/contract/zohoClient';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';

import { TEST_MEMBERSHIP_YEAR } from '@/test-helpers/membershipYear';
import { deleteMembershipsWithDependents, deletePeopleWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';
import { applicationTracks } from '@/test-helpers/applicationTracks';
jest.mock('@/lib/email', () => ({ runPaced: (tasks: Array<() => Promise<unknown>>) => Promise.all(tasks.map((t) => t())), sendEmail: jest.fn().mockResolvedValue(true) }));
jest.mock('@/lib/membership/contract/zohoClient', () => ({
    getAccessToken: jest.fn().mockResolvedValue('test-token'),
    getRequestStatus: jest.fn(),
    createRequest: jest.fn(),
    submitRequest: jest.fn(),
    getEmbeddedSignUrl: jest.fn(),
}));

const mockGetRequestStatus = getRequestStatus as jest.Mock;
const mockGetEmbeddedSignUrl = getEmbeddedSignUrl as jest.Mock;
const mockCreateRequest = createRequest as jest.Mock;

const TAG = 'closed-signature-test';

async function makePerson(role: string, data: { householdId?: number; isHouseholdLead?: boolean } = {}) {
    const householdId = data.householdId ?? (await prisma.household.create({ data: { name: `${role} ${TAG}` } })).id;
    return fixtureClient.person.create({ data: { email: `${role}-${crypto.randomUUID()}-${TAG}@example.com`, name: role, isHouseholdLead: data.householdId === undefined, ...data, householdId } });
}

/** A household whose lead has an open signing request, closed by a board member from outside it. */
async function closedApplication(data: Record<string, unknown> = {}) {
    const household = await prisma.household.create({ data: { name: `Applicant ${TAG}` } });
    const membership = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: household.id, status: 'NONE' } });
    const lead = await makePerson('lead', { householdId: household.id, isHouseholdLead: true });
    const requestId = `zoho-${crypto.randomUUID()}`;
    const process = await fixtureClient.orgMembershipProcess.create({
        data: {
            orgMembershipId: membership.id,
            kind: 'INITIAL',
            membershipYear: TEST_MEMBERSHIP_YEAR,
            ...applicationTracks('INITIAL', 'PENDING_EXTERNAL_ACTION'),
            zohoEnvelopeId: requestId,
            zohoActionId: `act-${requestId}`,
            zohoSignerPersonId: lead.id,
            ...data,
        },
    });
    const board = await makePerson('board');
    await archiveApplication(process.id, board.id);
    return { processId: process.id, requestId, leadId: lead.id, boardId: board.id, membershipId: membership.id };
}

/** Like closedApplication, but left open: the board's denial is what closes it. */
async function openApplication(data: Record<string, unknown> = {}) {
    const household = await prisma.household.create({ data: { name: `Applicant ${TAG}` } });
    const membership = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: household.id, status: 'NONE' } });
    const lead = await makePerson('lead', { householdId: household.id, isHouseholdLead: true });
    const requestId = `zoho-${crypto.randomUUID()}`;
    const process = await fixtureClient.orgMembershipProcess.create({
        data: { orgMembershipId: membership.id, kind: 'INITIAL', membershipYear: TEST_MEMBERSHIP_YEAR, ...applicationTracks('INITIAL', 'PENDING_EXTERNAL_ACTION'), zohoEnvelopeId: requestId, zohoActionId: `act-${requestId}`, zohoSignerPersonId: lead.id, ...data },
    });
    const board = await makePerson('board');
    return { processId: process.id, requestId, leadId: lead.id, boardId: board.id, membershipId: membership.id };
}

/** The board's deny, as the households route runs it: the unpaid applications close with it. */
async function deny(membershipId: number, boardId: number) {
    const actor = personActor(boardId);
    await prisma.$transaction(async (tx) => {
        const open = await lockOpenApplications(tx, membershipId);
        await apply(tx, HOUSEHOLD, { id: membershipId }, 'deny', { actor, reason: 'test deny' });
        await closeHouseholdApplications(tx, open, actor, 'deny');
    });
}

/** The board's deny, then its restore, which closes nothing. */
async function denyThenRestore(membershipId: number, boardId: number) {
    await deny(membershipId, boardId);
    await apply(prisma, HOUSEHOLD, { id: membershipId }, 'restore', { actor: personActor(boardId), reason: 'test restore' });
}

const deniedActivity = (processId: number) => prisma.paymentException.count({ where: { kind: 'DENIED_HOUSEHOLD_ACTIVITY', processId } });

const read = (id: number) => prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id } });

async function signatureAudits(processId: number) {
    const rows = await prisma.auditLog.findMany({
        where: { tableName: 'OrgMembershipProcess', affectedEntityId: processId },
        select: { actorId: true, actorSystem: true, newData: true },
    });
    return rows.filter((r) => JSON.stringify(normalizeAuditData(r.newData)).includes('"contractSignedAt":true'));
}

async function wipe() {
    const households = await prisma.household.findMany({ where: { name: { contains: TAG } }, select: { id: true } });
    const ids = households.map((h) => h.id);
    const processes = await prisma.orgMembershipProcess.findMany({ where: { orgMembership: { householdId: { in: ids } } }, select: { id: true } });
    await prisma.paymentException.deleteMany({ where: { processId: { in: processes.map((p) => p.id) } } });
    await deleteProcessesWithDependents(fixtureClient, {
        where: { OR: [{ orgMembership: { householdId: { in: ids } } }, { requestedForHouseholdId: { in: ids } }, { subjectPerson: { email: { contains: TAG } } }] },
    });
    await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: ids } });
    await deletePeopleWithDependents(fixtureClient, { email: { contains: TAG } });
    await prisma.household.deleteMany({ where: { id: { in: ids } } });
}

describe('a signature that lands while the application is closed', () => {
    const prevEnv = {
        id: process.env.ZOHO_CLIENT_ID,
        secret: process.env.ZOHO_CLIENT_SECRET,
        refresh: process.env.ZOHO_REFRESH_TOKEN,
    };

    beforeAll(async () => {
        process.env.ZOHO_CLIENT_ID = 'test-id';
        process.env.ZOHO_CLIENT_SECRET = 'test-secret';
        process.env.ZOHO_REFRESH_TOKEN = 'test-refresh';
        await wipe();
    });
    beforeEach(() => {
        mockGetRequestStatus.mockReset();
        mockGetEmbeddedSignUrl.mockReset();
        mockCreateRequest.mockReset();
    });
    afterAll(async () => {
        await wipe();
        for (const [k, v] of [['ZOHO_CLIENT_ID', prevEnv.id], ['ZOHO_CLIENT_SECRET', prevEnv.secret], ['ZOHO_REFRESH_TOKEN', prevEnv.refresh]] as const) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
        await prisma.$disconnect();
    });

    it('is recorded at reopen and advances the application, naming the signer and not the board member', async () => {
        const { processId, requestId, leadId, boardId } = await closedApplication();
        await fixtureClient.orgMembershipProcess.create({ data: { kind: 'PERSON_BG', subjectPersonId: leadId, ...applicationTracks('PERSON_BG', 'PENDING_BG_REVIEW'), bgConsentAt: new Date() } });
        expect(await findProcessByEnvelope(requestId)).toBeNull();
        mockGetRequestStatus.mockResolvedValue('completed');

        await expect(unarchiveApplication(processId, boardId)).resolves.toEqual({ status: 'PENDING_PAYMENT' });

        const row = await read(processId);
        expect(row.contractSignedAt).not.toBeNull();
        expect(row.zohoSignerPersonId).toBe(leadId);
        const audits = await signatureAudits(processId);
        expect(audits).toHaveLength(1);
        expect(audits[0]).toMatchObject({ actorId: SYSTEM_ACTOR, actorSystem: 'webhook:zoho-contract' });
    });

    it('Zoho down at reopen: the reopen succeeds and "Resume signing" records the signature without minting a link', async () => {
        const { processId, leadId, boardId } = await closedApplication();
        mockGetRequestStatus.mockRejectedValueOnce(new Error('Zoho 503'));

        await expect(unarchiveApplication(processId, boardId)).resolves.toEqual({ status: 'PENDING_EXTERNAL_ACTION' });
        expect((await read(processId)).contractSignedAt).toBeNull();

        mockGetRequestStatus.mockResolvedValue('completed');
        await expect(getOrCreateContractSigningUrl(leadId)).rejects.toMatchObject({ code: 'wrong_phase', message: expect.stringMatching(/already been signed/) });

        expect((await read(processId)).contractSignedAt).not.toBeNull();
        expect(mockGetEmbeddedSignUrl).not.toHaveBeenCalled();
        expect(mockCreateRequest).not.toHaveBeenCalled();
    });

    it('Zoho still waiting: reopen leaves the request alone and "Resume signing" mints a link for it', async () => {
        const { processId, requestId, leadId, boardId } = await closedApplication();
        mockGetRequestStatus.mockResolvedValue('in_progress');
        mockGetEmbeddedSignUrl.mockResolvedValue('https://sign.example/resume');

        await unarchiveApplication(processId, boardId);
        const row = await read(processId);
        expect(row.contractSignedAt).toBeNull();
        expect(row.zohoEnvelopeId).toBe(requestId);

        await expect(getOrCreateContractSigningUrl(leadId)).resolves.toBe('https://sign.example/resume');
    });

    it('a declined or expired request is untouched by reopen', async () => {
        const { processId, requestId, boardId } = await closedApplication();
        mockGetRequestStatus.mockResolvedValue('terminal');

        await expect(unarchiveApplication(processId, boardId)).resolves.toEqual({ status: 'PENDING_EXTERNAL_ACTION' });

        const row = await read(processId);
        expect(row.contractSignedAt).toBeNull();
        expect(row.zohoEnvelopeId).toBe(requestId);
    });

    it('a closed individual agreement signed at Zoho completes when reopened', async () => {
        const subject = await makePerson('subject');
        const board = await makePerson('board');
        const requestId = `zoho-${crypto.randomUUID()}`;
        const process = await fixtureClient.orgMembershipProcess.create({
            data: { kind: 'PERSON_AGREEMENT', membershipYear: TEST_MEMBERSHIP_YEAR, ...applicationTracks('PERSON_AGREEMENT', 'PENDING_EXTERNAL_ACTION'), subjectPersonId: subject.id, zohoEnvelopeId: requestId, zohoActionId: `act-${requestId}` },
        });
        await archiveApplication(process.id, board.id);
        mockGetRequestStatus.mockResolvedValue('completed');

        await unarchiveApplication(process.id, board.id);

        const row = await read(process.id);
        expect(row.contractSignedAt).not.toBeNull();
        expect(row.status).toBe('ACTIVE');
    });

    describe('across a denial of the household', () => {
        it('closed, then denied and restored: a signature found at reopen is not recorded and the family signs again', async () => {
            const { processId, membershipId, boardId, leadId } = await closedApplication({ bgConsentAt: new Date() });
            await denyThenRestore(membershipId, boardId);
            mockGetRequestStatus.mockResolvedValue('completed');

            await expect(unarchiveApplication(processId, boardId)).resolves.toEqual({ status: 'PENDING_EXTERNAL_ACTION' });

            const row = await read(processId);
            expect(row.contractSignedAt).toBeNull();
            expect(row.zohoEnvelopeId).toBeNull();
            expect(await signatureAudits(processId)).toHaveLength(0);

            // The next sign click has no old request to ask Zoho about, so nothing records it.
            mockGetRequestStatus.mockClear();
            await getOrCreateContractSigningUrl(leadId).catch(() => undefined);
            expect(mockGetRequestStatus).not.toHaveBeenCalled();
            expect((await read(processId)).contractSignedAt).toBeNull();
        });

        it('open until the denial closes it: a signature found at reopen after the restore is not recorded', async () => {
            const { processId, membershipId, boardId } = await openApplication({ bgConsentAt: new Date() });
            await denyThenRestore(membershipId, boardId);
            mockGetRequestStatus.mockResolvedValue('completed');

            await expect(unarchiveApplication(processId, boardId)).resolves.toEqual({ status: 'PENDING_EXTERNAL_ACTION' });

            const row = await read(processId);
            expect(row.contractSignedAt).toBeNull();
            expect(row.zohoEnvelopeId).toBeNull();
        });

        it('the request is forgotten without asking Zoho, so a pending one is replaced too', async () => {
            const { processId, requestId, membershipId, boardId } = await closedApplication();
            await denyThenRestore(membershipId, boardId);

            await unarchiveApplication(processId, boardId);

            expect(mockGetRequestStatus).not.toHaveBeenCalled();
            const row = await read(processId);
            expect(row).toMatchObject({ zohoEnvelopeId: null, zohoActionId: null, zohoSignerPersonId: null });
            const forgot = await prisma.auditLog.findMany({ where: { tableName: 'OrgMembershipProcess', affectedEntityId: processId, oldData: { path: ['zohoEnvelopeId'], equals: requestId } } });
            expect(forgot.map((r) => normalizeAuditData(r.newData))).toEqual([expect.objectContaining({ unarchived: true, zohoEnvelopeId: null, reason: 'household denied since close' })]);
        });

        it('a late signature for an application the denial closed records nothing and is raised for the board', async () => {
            const { processId, requestId, membershipId, boardId } = await openApplication({ bgConsentAt: new Date() });
            await deny(membershipId, boardId);
            expect(await findProcessByEnvelope(requestId)).toBeNull();

            expect(await raiseDeniedClosedSignature(requestId)).toBe(true);

            const row = await read(processId);
            expect([row.status, row.contractSignedAt]).toEqual(['ARCHIVED', null]);
            expect(await signatureAudits(processId)).toHaveLength(0);
            expect(await deniedActivity(processId)).toBe(1);
        });

        it('a late signature for a paid application the denial left open records nothing, moves nothing and is raised for the board', async () => {
            const { processId, membershipId, boardId } = await openApplication({ bgConsentAt: new Date(), paidAt: new Date() });
            await deny(membershipId, boardId);

            await markContractSigned(processId);

            const row = await read(processId);
            expect([row.status, row.contractSignedAt]).toEqual(['PENDING_EXTERNAL_ACTION', null]);
            expect(await signatureAudits(processId)).toHaveLength(0);
            expect(await deniedActivity(processId)).toBe(1);
        });

        it('paid through the denial and closed by its refund: reopen after the restore forgets the request without asking Zoho', async () => {
            const { processId, requestId, membershipId, boardId } = await openApplication({ bgConsentAt: new Date(), paidAt: new Date() });
            await deny(membershipId, boardId);
            expect((await read(processId)).status).toBe('PENDING_EXTERNAL_ACTION');

            await expect(recordRefund(processId, boardId, 'refunded in Shopify')).resolves.toEqual({ status: 'ARCHIVED' });
            const refundClose = await prisma.auditLog.findFirst({ where: { tableName: 'OrgMembershipProcess', affectedEntityId: processId }, orderBy: { id: 'desc' } });
            expect(normalizeAuditData(refundClose?.newData)).toMatchObject({ status: 'ARCHIVED', refundRecorded: true, closeReason: 'household denied' });

            await apply(prisma, HOUSEHOLD, { id: membershipId }, 'restore', { actor: personActor(boardId), reason: 'test restore' });
            mockGetRequestStatus.mockResolvedValue('completed');
            await expect(unarchiveApplication(processId, boardId)).resolves.toEqual({ status: 'PENDING_EXTERNAL_ACTION' });

            expect(mockGetRequestStatus).not.toHaveBeenCalled();
            const row = await read(processId);
            expect(row).toMatchObject({ paidAt: null, contractSignedAt: null, zohoEnvelopeId: null, zohoActionId: null, zohoSignerPersonId: null });
            const forgot = await prisma.auditLog.findMany({ where: { tableName: 'OrgMembershipProcess', affectedEntityId: processId, oldData: { path: ['zohoEnvelopeId'], equals: requestId } } });
            expect(forgot.map((r) => normalizeAuditData(r.newData))).toEqual([expect.objectContaining({ unarchived: true, reason: 'household denied since close' })]);
        });

        it('a board-recorded signature on a denied household is refused', async () => {
            const { processId, membershipId, boardId } = await openApplication({ paidAt: new Date() });
            await deny(membershipId, boardId);

            await expect(markContractSigned(processId, boardId, true)).rejects.toMatchObject({ code: 'wrong_phase' });
            expect((await read(processId)).contractSignedAt).toBeNull();
        });

        it('a signature recorded before the close still carries over', async () => {
            const signedAt = new Date();
            const { processId, membershipId, boardId } = await openApplication({ contractSignedAt: signedAt, bgConsentAt: new Date() });
            await denyThenRestore(membershipId, boardId);

            await unarchiveApplication(processId, boardId);
            expect((await read(processId)).contractSignedAt).toEqual(signedAt);
            expect(mockGetRequestStatus).not.toHaveBeenCalled();
        });
    });
});
