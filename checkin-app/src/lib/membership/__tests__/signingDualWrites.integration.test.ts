/**
 * @jest-environment node
 */
/**
 * Every signing write lands on both copies: the application's signing columns or the
 * agreement row, and its SigningRequest. Each event runs through its own service
 * function, and the two copies are compared afterwards.
 */
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { snapshotBoardSettings } from '@/test-helpers/boardSettings';
import { deleteMembershipsWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';
import { systemActor } from '@/lib/auditActor';
import { householdYear } from '@/lib/membership/lifecycle';
import { TEST_MEMBERSHIP_YEAR } from '@/test-helpers/membershipYear';
import { startIntake, submitIntake } from '@/lib/membership/intake';
import { markCheckStarted } from '@/lib/membership/checkStarted';
import {
    closeEndedPersonAgreement,
    getOrCreateContractSigningUrl,
    markContractSigned,
    pullSignatureStatus,
    resetSigning,
    setZohoEnvelope,
} from '@/lib/membership/external';
import { certifyPaymentPlan } from '@/lib/membership/payment';
import { recordRefund } from '@/lib/membership/refund';
import { archiveApplication, closeHouseholdApplications, lockOpenApplications, unarchiveApplication } from '@/lib/membership/archive';
import { createRenewalProcess } from '@/lib/membership/renewal';
import { changeAgreementMinimum } from '@/lib/membership/agreementAdoption';
import { archiveOpenKvas, createKva } from '@/lib/membership/keyVolunteerProcess';
import { closePersonAgreementOnLead, openPersonAgreement } from '@/lib/membership/personAgreementTriggers';
import { zohoSign } from '@/lib/membership/contract/zohoProvider';
import { copySigningToRequests } from '@/lib/membership/signingRequestCopy';
import type { OrgMembershipProcess, OrgMembershipProcessKind, SigningRequest } from '@/generated/prisma/client';
import { applicationTracks } from '@/test-helpers/applicationTracks';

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
const TAG = 'signing-dual-writes-test';
const ACTOR = systemActor('system:membership-bg-settle');
const AGREEMENT_KINDS: readonly OrgMembershipProcessKind[] = ['MEMBERSHIP_RESIGN', 'PERSON_AGREEMENT', 'KEY_VOLUNTEER_AGREEMENT'];

let seq = 0;
let restoreBoardSettings: () => Promise<void> = async () => {};

/** A recheck window and a boundary a month out, so a check stamped today is current and a membership year is live. */
async function setCheckPolicy() {
    const data = { bgRecheckMonths: 12, orgMembershipYearBoundary: new Date(Date.now() + 30 * 86400_000) };
    await prisma.boardSettings.upsert({ where: { id: 1 }, create: { id: 1, ...data }, update: data });
}

async function board(): Promise<number> {
    const n = seq++;
    const p = await fixtureClient.person.create({
        data: { email: `board-${n}-${TAG}@example.com`, name: 'Board', isBoardMember: true, isHouseholdLead: true, household: { create: { name: `Board ${n} ${TAG}` } }, roles: { create: [{ role: 'BOARD' }] } },
    });
    return p.id;
}

/** A household with a lead, an adult who isn't a lead, an address, an emergency contact and a membership row. */
async function family(status: 'NONE' | 'ACTIVE' = 'NONE') {
    const n = seq++;
    const household = await prisma.household.create({
        data: { name: `Family ${n} ${TAG}`, line1: '123 Test St', city: 'Austin', state: 'TX', postalCode: '78701' },
    });
    const lead = await fixtureClient.person.create({
        data: { email: `lead-${n}-${TAG}@example.com`, name: 'Lead Parent', isDeclaredAdult: true, householdId: household.id },
    });
    await prisma.person.update({ where: { id: lead.id }, data: { isHouseholdLead: true } });
    const adult = await fixtureClient.person.create({
        data: { email: `adult-${n}-${TAG}@example.com`, name: 'Other Adult', isDeclaredAdult: true, householdId: household.id },
    });
    await prisma.emergencyContact.create({ data: { householdId: household.id, name: 'Out Of House', phone: '555-555-1212', phoneDigits: '5555551212', priority: 0 } });
    const membership = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: household.id, status } });
    return { householdId: household.id, orgMembershipId: membership.id, leadId: lead.id, adultId: adult.id };
}

/** The request a process row's signing columns map to. */
function expectedRequest(p: OrgMembershipProcess) {
    const household = p.kind === 'MEMBERSHIP_RESIGN' || p.kind === 'INITIAL' || p.kind === 'RENEWAL';
    return {
        document: p.kind === 'KEY_VOLUNTEER_AGREEMENT' ? 'KEY_VOLUNTEER' : 'MEMBERSHIP',
        orgMembershipId: household ? p.orgMembershipId : null,
        subjectPersonId: household ? null : p.subjectPersonId,
        agreementVersion: p.agreementVersion,
        agreementSha256: p.agreementSha256,
        zohoEnvelopeId: p.zohoEnvelopeId,
        zohoActionId: p.zohoActionId,
        zohoClaimedAt: p.zohoClaimedAt,
        claimedById: p.zohoSignerPersonId,
        contractSignedAt: p.contractSignedAt,
        signedById: p.contractSignedAt ? p.zohoSignerPersonId : null,
        signatureSource: p.signatureSource,
        closed: p.status === 'ARCHIVED',
    };
}

function copied(r: SigningRequest) {
    return {
        document: r.document,
        orgMembershipId: r.orgMembershipId,
        subjectPersonId: r.subjectPersonId,
        agreementVersion: r.agreementVersion,
        agreementSha256: r.agreementSha256,
        zohoEnvelopeId: r.zohoEnvelopeId,
        zohoActionId: r.zohoActionId,
        zohoClaimedAt: r.zohoClaimedAt,
        claimedById: r.claimedById,
        contractSignedAt: r.contractSignedAt,
        signedById: r.signedById,
        signatureSource: r.signatureSource,
        closed: r.archivedAt !== null,
    };
}

async function requestOf(processId: number): Promise<SigningRequest> {
    const p = await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: processId } });
    const requestId = AGREEMENT_KINDS.includes(p.kind) ? p.id : p.signingRequestId;
    if (requestId === null) throw new Error(`process ${processId} has no signing request`);
    return prisma.signingRequest.findUniqueOrThrow({ where: { id: requestId } });
}

/** The process row and its request agree; returns the request. */
async function agreed(processId: number): Promise<SigningRequest> {
    const p = await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: processId } });
    const request = await requestOf(processId);
    expect(copied(request)).toEqual(expectedRequest(p));
    expect(request.status).toBe(request.archivedAt ? 'ARCHIVED' : request.contractSignedAt ? 'ACTIVE' : 'PENDING_EXTERNAL_ACTION');
    return request;
}

const NEXT_YEAR = new Date().getUTCFullYear() + 1;

/** A member household whose only signature is at version 1; returns its membership id. */
async function signedAtVersionOne(): Promise<number> {
    const { orgMembershipId } = await family('ACTIVE');
    await fixtureClient.orgMembershipProcess.create({
        data: { kind: 'INITIAL', orgMembershipId, ...applicationTracks('INITIAL', 'ACTIVE'), agreementVersion: 1, contractSignedAt: new Date(), bgClearedAt: new Date(), paidAt: new Date(), membershipYear: TEST_MEMBERSHIP_YEAR },
    });
    return orgMembershipId;
}

async function versions(document: 'MEMBERSHIP' | 'KEY_VOLUNTEER', adoptedById: number) {
    const key = document === 'MEMBERSHIP' ? 'membership' : 'key-volunteer';
    await prisma.agreementDocumentVersion.createMany({
        data: [1, 2].map((version) => ({ document, version, s3Key: `agreements/${key}/${version}.pdf`, sha256: `${key}-${version}`, byteSize: 1, pageCount: 1, minimumVersion: 1, adoptedById })),
    });
}

async function wipe() {
    const households = await prisma.household.findMany({ where: { name: { contains: TAG } }, select: { id: true } });
    const ids = households.map((h) => h.id);
    const people = (await prisma.person.findMany({ where: { email: { contains: TAG } }, select: { id: true } })).map((p) => p.id);
    const memberships = (await prisma.orgMembership.findMany({ where: { householdId: { in: ids } }, select: { id: true } })).map((m) => m.id);
    const processes = await prisma.orgMembershipProcess.findMany({
        where: { OR: [{ orgMembershipId: { in: memberships } }, { requestedForHouseholdId: { in: ids } }, { subjectPersonId: { in: people } }] },
        select: { id: true, signingRequestId: true },
    });
    const processIds = processes.map((p) => p.id);
    const requestIds = [...processIds, ...processes.flatMap((p) => (p.signingRequestId === null ? [] : [p.signingRequestId]))];
    await prisma.backgroundCheckAttestation.deleteMany({ where: { processId: { in: processIds } } });
    await prisma.auditLog.deleteMany({ where: { OR: [{ tableName: 'OrgMembershipProcess', affectedEntityId: { in: processIds } }, { tableName: 'SigningRequest', affectedEntityId: { in: requestIds } }] } });
    await deleteProcessesWithDependents(fixtureClient, { where: { id: { in: processIds } } });
    await prisma.signingRequest.deleteMany({ where: { OR: [{ id: { in: requestIds } }, { subjectPersonId: { in: people } }] } });
    await prisma.agreementDocumentVersion.deleteMany({ where: { adoptedById: { in: people } } });
    await prisma.agreementMinimumChange.deleteMany({ where: { changedById: { in: people } } });
    await deleteMembershipsWithDependents(fixtureClient, { id: { in: memberships } });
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
    await setCheckPolicy();
    jest.clearAllMocks();
    zoho.getAccessToken.mockResolvedValue('token');
    zoho.submitRequest.mockResolvedValue(undefined);
    zoho.getEmbeddedSignUrl.mockResolvedValue('https://sign.example/embed');
    zoho.getRequestStatus.mockResolvedValue('in_progress');
    zoho.recallRequest.mockResolvedValue(undefined);
});
afterAll(async () => {
    await wipe();
    await restoreBoardSettings();
    await prisma.$disconnect();
});

describe('an application and its request', () => {
    it('opens a request at create and copies every signing write to it', async () => {
        const boardId = await board();
        const { leadId, orgMembershipId } = await family();

        const app = (await startIntake(leadId)).id;
        const opened = await agreed(app);
        expect(opened).toMatchObject({ orgMembershipId, archivedAt: null, contractSignedAt: null });
        expect(await prisma.auditLog.findFirst({ where: { tableName: 'SigningRequest', affectedEntityId: opened.id, action: 'CREATE' } }))
            .toMatchObject({ newData: expect.objectContaining({ applicationId: app }) });
        await submitIntake(leadId);

        zoho.createRequest.mockResolvedValueOnce({ requestId: `${TAG}-env-1`, actionId: 'action-1', documentId: 'doc-1' });
        await getOrCreateContractSigningUrl(leadId);
        expect(await agreed(app)).toMatchObject({ id: opened.id, zohoEnvelopeId: `${TAG}-env-1`, claimedById: leadId });

        await resetSigning(app, boardId, 'sent to the wrong lead');
        expect(await agreed(app)).toMatchObject({ zohoEnvelopeId: null, claimedById: null });

        zoho.createRequest.mockRejectedValueOnce(new Error('signing service down'));
        await expect(getOrCreateContractSigningUrl(leadId)).rejects.toThrow('signing service down');
        expect(await agreed(app)).toMatchObject({ zohoEnvelopeId: null, claimedById: null });

        await setZohoEnvelope(app, `${TAG}-env-2`, boardId);
        expect(await agreed(app)).toMatchObject({ zohoEnvelopeId: `${TAG}-env-2` });

        zoho.getRequestStatus.mockResolvedValueOnce('terminal');
        await pullSignatureStatus(await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: app } }), leadId);
        expect(await agreed(app)).toMatchObject({ zohoEnvelopeId: null });

        await markContractSigned(app, boardId, true);
        expect(await agreed(app)).toMatchObject({ id: opened.id, status: 'ACTIVE', signatureSource: 'BOARD_RECORDED', signedById: null });
    });

    it("closes with the Board's close and reopens with its reopen", async () => {
        const boardId = await board();
        const { leadId } = await family();
        const app = (await startIntake(leadId)).id;
        await submitIntake(leadId);

        await archiveApplication(app, boardId);
        expect(await agreed(app)).toMatchObject({ status: 'ARCHIVED', archivedReason: 'APPLICATION_CLOSED' });

        await unarchiveApplication(app, boardId);
        expect(await agreed(app)).toMatchObject({ status: 'PENDING_EXTERNAL_ACTION', archivedReason: null });
    });

    it("closes with a household's denial", async () => {
        const { leadId, orgMembershipId } = await family();
        const app = (await startIntake(leadId)).id;

        await prisma.$transaction(async (tx) => {
            const open = await lockOpenApplications(tx, orgMembershipId);
            await closeHouseholdApplications(tx, open, ACTOR, 'deny');
        });
        expect(await agreed(app)).toMatchObject({ archivedReason: 'APPLICATION_CLOSED' });
    });

    it("closes when a denied household's payment is refunded", async () => {
        const boardId = await board();
        const { leadId, orgMembershipId } = await family();
        const app = (await startIntake(leadId)).id;
        await submitIntake(leadId);
        await markCheckStarted(leadId, leadId);
        await markContractSigned(app);
        const process = await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: app }, select: { id: true, kind: true, membershipYear: true } });
        await certifyPaymentPlan(app, boardId, { year: householdYear(process) });
        await fixtureClient.orgMembership.update({ where: { id: orgMembershipId }, data: { status: 'DENIED' } });

        await recordRefund(app, boardId, 'refunded in the store');
        expect(await agreed(app)).toMatchObject({ status: 'ARCHIVED', archivedReason: 'APPLICATION_CLOSED' });
    });

    it('opens a request for a renewal', async () => {
        const { orgMembershipId } = await family('ACTIVE');
        const renewal = await createRenewalProcess(orgMembershipId, NEXT_YEAR);
        expect(renewal).not.toBeNull();
        expect(await agreed(renewal!.id)).toMatchObject({ orgMembershipId, status: 'PENDING_EXTERNAL_ACTION' });
    });

    it('gives a signing write on an open application with no request a request', async () => {
        const boardId = await board();
        const { orgMembershipId } = await family();
        const bare = await fixtureClient.orgMembershipProcess.create({ data: { kind: 'INITIAL', orgMembershipId, ...applicationTracks('INITIAL', 'PENDING_EXTERNAL_ACTION'), membershipYear: TEST_MEMBERSHIP_YEAR } });

        await setZohoEnvelope(bare.id, `${TAG}-env-bare`, boardId);
        expect(await agreed(bare.id)).toMatchObject({ zohoEnvelopeId: `${TAG}-env-bare` });
    });
});

describe('a raised minimum and a re-sign', () => {
    it('opens the re-sign, clears a request below the minimum, and supersedes the re-sign on a signature', async () => {
        const boardId = await board();
        await versions('MEMBERSHIP', boardId);
        const owing = await signedAtVersionOne();
        const sent = await family('ACTIVE');
        const sentRenewal = (await createRenewalProcess(sent.orgMembershipId, NEXT_YEAR))!.id;
        await setZohoEnvelope(sentRenewal, `${TAG}-env-below`, boardId);

        await changeAgreementMinimum(boardId, { document: 'MEMBERSHIP', minimumVersion: 2, resignTiming: 'NOW' });
        expect(await agreed(sentRenewal)).toMatchObject({ zohoEnvelopeId: null, agreementVersion: null, archivedAt: null });
        const resign = await prisma.orgMembershipProcess.findFirstOrThrow({ where: { kind: 'MEMBERSHIP_RESIGN', orgMembershipId: owing } });
        expect(await agreed(resign.id)).toMatchObject({ id: resign.id, orgMembershipId: owing, status: 'PENDING_EXTERNAL_ACTION' });

        const renewal = (await createRenewalProcess(owing, NEXT_YEAR))!.id;
        await markContractSigned(renewal, boardId, true);
        expect(await agreed(renewal)).toMatchObject({ status: 'ACTIVE', agreementVersion: 2 });
        expect(await agreed(resign.id)).toMatchObject({ status: 'ARCHIVED', archivedReason: 'SUPERSEDED' });
    });

    /** A household owing a re-sign whose closed renewal's request stayed open for it; returns the renewal. */
    async function heldForResign(boardId: number, owing: number): Promise<number> {
        const renewal = (await createRenewalProcess(owing, NEXT_YEAR))!.id;
        await changeAgreementMinimum(boardId, { document: 'MEMBERSHIP', minimumVersion: 2, resignTiming: 'NOW' });
        await archiveApplication(renewal, boardId);
        expect((await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: renewal } })).status).toBe('ARCHIVED');
        expect(await requestOf(renewal)).toMatchObject({ archivedAt: null, status: 'PENDING_EXTERNAL_ACTION' });
        return renewal;
    }

    it('keeps an unsigned request open when its application closes while the household owes a re-sign, until a signature settles it', async () => {
        const boardId = await board();
        await versions('MEMBERSHIP', boardId);
        const owing = await signedAtVersionOne();
        const held = await heldForResign(boardId, owing);

        const next = (await createRenewalProcess(owing, NEXT_YEAR))!.id;
        expect(await requestOf(held)).toMatchObject({ archivedAt: null });
        await markContractSigned(next, boardId, true);
        expect(await agreed(next)).toMatchObject({ status: 'ACTIVE', agreementVersion: 2 });
        expect(await requestOf(held)).toMatchObject({ status: 'ARCHIVED', archivedReason: 'APPLICATION_CLOSED' });
    });

    it('closes a request held for the re-sign once a re-sign row stands for it', async () => {
        const boardId = await board();
        await versions('MEMBERSHIP', boardId);
        const owing = await signedAtVersionOne();
        const held = await heldForResign(boardId, owing);

        const resign = await prisma.$transaction(async (tx) => {
            const created = await tx.orgMembershipProcess.create({
                data: { kind: 'MEMBERSHIP_RESIGN', orgMembershipId: owing, ...applicationTracks('MEMBERSHIP_RESIGN', 'PENDING_EXTERNAL_ACTION'), membershipYear: TEST_MEMBERSHIP_YEAR },
            });
            await copySigningToRequests(tx, [created.id]);
            return created;
        });
        expect(await agreed(resign.id)).toMatchObject({ status: 'PENDING_EXTERNAL_ACTION' });
        expect(await requestOf(held)).toMatchObject({ status: 'ARCHIVED', archivedReason: 'APPLICATION_CLOSED' });
    });

    it('closes a Key Volunteer agreement below a raised minimum and opens one at the current version', async () => {
        const boardId = await board();
        await versions('KEY_VOLUNTEER', boardId);
        const { adultId } = await family();
        await prisma.personRole.create({ data: { personId: adultId, role: 'KEY_VOLUNTEER' } });
        const old = await prisma.$transaction((tx) => createKva(tx, adultId, 1, ACTOR));

        await changeAgreementMinimum(boardId, { document: 'KEY_VOLUNTEER', minimumVersion: 2 });
        expect(await agreed(old.id)).toMatchObject({ status: 'ARCHIVED', archivedReason: 'SUPERSEDED' });
        const fresh = await prisma.orgMembershipProcess.findFirstOrThrow({ where: { kind: 'KEY_VOLUNTEER_AGREEMENT', subjectPersonId: adultId, status: 'PENDING_EXTERNAL_ACTION' } });
        expect(await agreed(fresh.id)).toMatchObject({ document: 'KEY_VOLUNTEER', subjectPersonId: adultId, agreementVersion: 2 });
    });
});

describe("a person's agreement and its request", () => {
    it('a Key Volunteer agreement opened and closed by its role removal', async () => {
        const { adultId } = await family();
        const kva = await prisma.$transaction((tx) => createKva(tx, adultId, 1, ACTOR));
        expect(await agreed(kva.id)).toMatchObject({ id: kva.id, document: 'KEY_VOLUNTEER', subjectPersonId: adultId });

        await prisma.$transaction((tx) => archiveOpenKvas(tx, { subjectPersonId: adultId }, ACTOR, 'Key Volunteer role removed', 'RECALL'));
        expect(await agreed(kva.id)).toMatchObject({ status: 'ARCHIVED', archivedReason: 'RECALL' });
    });

    it("an adult's agreement closed on becoming a lead, closed at year end, and signed", async () => {
        const { adultId } = await family('ACTIVE');
        const today = new Date();

        const onLead = await openPersonAgreement(adultId, today, TEST_MEMBERSHIP_YEAR);
        expect(onLead).not.toBeNull();
        expect(await agreed(onLead!.id)).toMatchObject({ document: 'MEMBERSHIP', subjectPersonId: adultId, orgMembershipId: null });
        await prisma.$transaction((tx) => closePersonAgreementOnLead(tx, adultId));
        expect(await agreed(onLead!.id)).toMatchObject({ archivedReason: 'LEAD' });

        const yearEnd = await openPersonAgreement(adultId, today, TEST_MEMBERSHIP_YEAR + 1);
        expect(await closeEndedPersonAgreement(yearEnd!)).toBe('closed');
        expect(await agreed(yearEnd!.id)).toMatchObject({ archivedReason: 'YEAR_ENDED' });

        const signed = await openPersonAgreement(adultId, today, TEST_MEMBERSHIP_YEAR + 2);
        await markContractSigned(signed!.id);
        expect(await agreed(signed!.id)).toMatchObject({ status: 'ACTIVE' });
    });
});
