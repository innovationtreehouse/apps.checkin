/**
 * @jest-environment node
 */
/**
 * The Board raising an agreement's minimum while a request is unsigned, or while one
 * is being created: which file Zoho is sent, which request is recalled, and what the
 * row records. Only the Zoho client and S3 are mocked, so the bytes reaching Zoho
 * are the adopted version's own.
 */
import { getServerSession } from 'next-auth/next';
import { PDFDocument } from 'pdf-lib';
import { Client } from 'pg';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import * as zoho from '@/lib/membership/contract/zohoClient';
import { POST as SIGN } from '@/app/api/membership/contract/sign/route';
import { POST as ZOHO_WEBHOOK } from '@/app/api/webhooks/zoho/route';
import { adoptAgreementVersion } from '@/lib/membership/agreementAdoption';
import { listAgreementResign } from '@/lib/membership/agreementResign';
import { agreementVersionKey, sha256Hex } from '@/lib/membership/contract/agreementVersionFile';
import { startKeyVolunteerSigning } from '@/lib/membership/keyVolunteer';
import type { AgreementDocument, PersonRoleKind } from '@/generated/prisma/client';
import { setMembershipYearBoundary } from '@/test-helpers/boardSettings';
import { TEST_MEMBERSHIP_YEAR } from '@/test-helpers/membershipYear';
import { applicationTracks } from '@/test-helpers/applicationTracks';
import { deleteMembershipsWithDependents, deletePeopleWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';

const mockFiles = new Map<string, Buffer>();

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@aws-sdk/client-s3', () => ({
    ...jest.requireActual('@aws-sdk/client-s3'),
    S3Client: class {
        async send(command: { input: { Key: string } }) {
            const bytes = mockFiles.get(command.input.Key);
            if (!bytes) throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
            return { Body: { transformToByteArray: async () => new Uint8Array(bytes) } };
        }
    },
}));
// Off prod the PDF is watermarked before it is sent; passed through so the bytes sent are the file's.
jest.mock('@/lib/membership/contract/agreementDocument', () => ({
    ...jest.requireActual('@/lib/membership/contract/agreementDocument'),
    stampWatermark: async (pdf: Buffer) => pdf,
}));
jest.mock('@/lib/membership/contract/zohoClient', () => ({
    getAccessToken: jest.fn(),
    createRequest: jest.fn(),
    submitRequest: jest.fn(),
    getEmbeddedSignUrl: jest.fn(),
    getRequestStatus: jest.fn(),
    recallRequest: jest.fn(),
}));

const TAG = 'agreement-raise-signing-test';
const SECRET = 'zoho-raise-secret';
const ENV = { ZOHO_CLIENT_ID: 'cid', ZOHO_CLIENT_SECRET: 'csecret', ZOHO_REFRESH_TOKEN: 'rtoken', ZOHO_WEBHOOK_SECRET: SECRET, AGREEMENT_PDF_S3_BUCKET: 'agreements-test' };
const REQUEST = (n: number) => `REQ-${n}-${TAG}`;
const NOTHING_STORED = { zohoEnvelopeId: null, zohoActionId: null, zohoSignerPersonId: null, contractSignedAt: null };

const createRequest = jest.mocked(zoho.createRequest);
const recallRequest = jest.mocked(zoho.recallRequest);
const getAccessToken = jest.mocked(zoho.getAccessToken);

const savedEnv = Object.fromEntries(Object.keys(ENV).map((key) => [key, process.env[key]]));
let restoreBoardSettings: () => Promise<void> = async () => {};
let boardId: number;
let created: number;

/** The file placed for a version; every version's bytes differ. */
const fileOf = (document: AgreementDocument, version: number) => {
    const bytes = mockFiles.get(agreementVersionKey(document, version));
    if (!bytes) throw new Error(`No file placed for ${document} ${version}`);
    return bytes;
};
const recorded = (document: AgreementDocument, version: number) => ({ agreementVersion: version, agreementSha256: sha256Hex(fileOf(document, version)), signatureSource: 'ZOHO' });
const row = (id: number) => prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id } });

/** The bytes given to Zoho's nth create call are exactly `version`'s file. */
function expectZohoSent(nth: number, document: AgreementDocument, version: number) {
    expect(sha256Hex(createRequest.mock.calls[nth - 1][0].pdf)).toBe(sha256Hex(fileOf(document, version)));
}

function adoptSecondVersion(document: AgreementDocument, minimumVersion: number) {
    const resignTiming = document === 'MEMBERSHIP' && minimumVersion > 1 ? 'NOW' as const : null;
    return adoptAgreementVersion(boardId, { document, minimumVersion, resignTiming, sha256: sha256Hex(fileOf(document, 2)) });
}

/** Runs `during` while Zoho's next create call is in progress. */
function whileCreating(during: () => Promise<unknown>) {
    const answer = createRequest.getMockImplementation();
    if (!answer) throw new Error('createRequest has no implementation');
    createRequest.mockImplementationOnce(async (params) => {
        const result = await answer(params);
        await during();
        return result;
    });
}

async function sign(personId: number) {
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: personId, isSysadmin: false, isBoardMember: false } });
    const res = await SIGN(new Request('http://localhost:4000/api/membership/contract/sign', { method: 'POST' }) as unknown as Parameters<typeof SIGN>[0]);
    return { status: res.status, body: await res.json() };
}

async function completeAtZoho(requestId: string) {
    const res = await ZOHO_WEBHOOK(new Request('http://localhost:4000/api/webhooks/zoho', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-zoho-webhook-token': SECRET },
        body: JSON.stringify({ requests: { request_id: requestId, request_status: 'completed' } }),
    }));
    return { status: res.status, body: await res.json() };
}

function person(name: string, roles: PersonRoleKind[] = []) {
    return fixtureClient.person.create({
        data: {
            email: `${name}-${TAG}@example.com`, name, isHouseholdLead: true, isBoardMember: roles.includes('BOARD'),
            household: { create: { name: `${TAG} ${name}` } },
            roles: { create: roles.map((role) => ({ role })) },
        },
    });
}

/** A member household that signed version 1 when it joined and has an unsigned renewal. */
async function renewingHousehold() {
    const lead = await person('lead');
    const membership = await fixtureClient.orgMembership.create({ data: { memberSince: new Date('2026-01-01'), householdId: lead.householdId, status: 'ACTIVE' } });
    const base = { orgMembershipId: membership.id, membershipYear: TEST_MEMBERSHIP_YEAR };
    await fixtureClient.orgMembershipProcess.create({
        data: { ...base, kind: 'INITIAL', ...applicationTracks('INITIAL', 'ACTIVE'), agreementVersion: 1, contractSignedAt: new Date(), bgClearedAt: new Date(), paidAt: new Date() },
    });
    const renewal = await fixtureClient.orgMembershipProcess.create({ data: { ...base, kind: 'RENEWAL', ...applicationTracks('RENEWAL', 'PENDING_EXTERNAL_ACTION') } });
    const onResignList = async () => (await listAgreementResign()).find((r) => r.kind === 'HOUSEHOLD' && r.householdId === lead.householdId);
    return { leadId: lead.id, householdId: lead.householdId, membershipId: membership.id, renewalId: renewal.id, onResignList };
}

async function wipe() {
    const people = await prisma.person.findMany({ where: { email: { contains: TAG } }, select: { id: true, householdId: true } });
    const ids = people.map((p) => p.id);
    const householdIds = people.map((p) => p.householdId);
    const processes = await prisma.orgMembershipProcess.findMany({
        where: { OR: [{ subjectPersonId: { in: ids } }, { orgMembership: { householdId: { in: householdIds } } }] },
        select: { id: true },
    });
    const processIds = processes.map((p) => p.id);
    await prisma.auditLog.deleteMany({ where: { OR: [{ actorId: { in: ids } }, { tableName: 'OrgMembershipProcess', affectedEntityId: { in: processIds } }] } });
    await deleteProcessesWithDependents(fixtureClient, { where: { id: { in: processIds } } });
    await prisma.agreementDocumentVersion.deleteMany({ where: { adoptedById: { in: ids } } });
    await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: householdIds } });
    await deletePeopleWithDependents(fixtureClient, { id: { in: ids } });
    await prisma.household.deleteMany({ where: { id: { in: householdIds } } });
}

beforeAll(async () => {
    Object.assign(process.env, ENV);
    restoreBoardSettings = await setMembershipYearBoundary();
    for (const document of ['MEMBERSHIP', 'KEY_VOLUNTEER'] as const) {
        for (const version of [1, 2]) {
            const pdf = await PDFDocument.create();
            pdf.setTitle(`${document} version ${version}`);
            pdf.addPage([612, 792]);
            mockFiles.set(agreementVersionKey(document, version), Buffer.from(await pdf.save()));
        }
    }
});

beforeEach(async () => {
    await wipe();
    boardId = (await person('board', ['BOARD'])).id;
    await prisma.agreementDocumentVersion.createMany({
        data: (['MEMBERSHIP', 'KEY_VOLUNTEER'] as const).map((document) => ({
            document, version: 1, s3Key: agreementVersionKey(document, 1), sha256: sha256Hex(fileOf(document, 1)),
            byteSize: fileOf(document, 1).length, pageCount: 1, minimumVersion: 1, adoptedById: boardId,
        })),
    });
    created = 0;
    jest.clearAllMocks();
    // Reset, so a one-shot answer a failed test left unused can't reach the next one.
    getAccessToken.mockReset().mockResolvedValue('tok');
    createRequest.mockReset().mockImplementation(async () => {
        created++;
        return { requestId: REQUEST(created), actionId: `ACT-${created}`, documentId: `DOC-${created}` };
    });
    jest.mocked(zoho.getEmbeddedSignUrl).mockResolvedValue('https://sign.example.com/embed');
    jest.mocked(zoho.getRequestStatus).mockResolvedValue('in_progress');
});

afterAll(async () => {
    await wipe();
    await restoreBoardSettings();
    for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
});

describe('the Board raises the minimum while a renewal is unsigned', () => {
    it('recalls the old request, sends Zoho the new version on the next "Sign", and only that request signs', async () => {
        const { leadId, membershipId, renewalId, onResignList } = await renewingHousehold();
        expect((await sign(leadId)).status).toBe(200);
        expectZohoSent(1, 'MEMBERSHIP', 1);
        expect(await row(renewalId)).toMatchObject({ zohoEnvelopeId: REQUEST(1), ...recorded('MEMBERSHIP', 1) });

        await adoptSecondVersion('MEMBERSHIP', 2);

        expect(await prisma.orgMembershipProcess.count({ where: { orgMembershipId: membershipId, kind: 'MEMBERSHIP_RESIGN' } })).toBe(0);
        expect(recallRequest.mock.calls).toEqual([['tok', REQUEST(1)]]);
        expect(await row(renewalId)).toMatchObject({ ...NOTHING_STORED, agreementVersion: null });
        expect(await onResignList()).toMatchObject({ signedVersion: 1, minimumVersion: 2, processId: renewalId });

        expect((await sign(leadId)).status).toBe(200);
        expect(createRequest).toHaveBeenCalledTimes(2);
        expectZohoSent(2, 'MEMBERSHIP', 2);
        expect(await row(renewalId)).toMatchObject({ zohoEnvelopeId: REQUEST(2), ...recorded('MEMBERSHIP', 2), contractSignedAt: null });

        const unmatched = jest.spyOn(console, 'error').mockImplementation(() => {});
        expect(await completeAtZoho(REQUEST(1))).toEqual({ status: 200, body: { ok: true, ignored: 'unknown request' } });
        unmatched.mockRestore();
        expect(await row(renewalId)).toMatchObject({ zohoEnvelopeId: REQUEST(2), contractSignedAt: null });
        expect(await onResignList()).toBeDefined();

        expect(await completeAtZoho(REQUEST(2))).toEqual({ status: 200, body: { ok: true } });
        expect(await row(renewalId)).toMatchObject({ contractSignedAt: expect.any(Date), ...recorded('MEMBERSHIP', 2) });
        expect(await onResignList()).toBeUndefined();
    });
});

describe('the Board adopts a version while a request is being created', () => {
    it('raised minimum: recalls the renewal\'s request, stores nothing, and the next "Sign" sends the new version', async () => {
        const { leadId, renewalId } = await renewingHousehold();
        whileCreating(() => adoptSecondVersion('MEMBERSHIP', 2));

        expect(await sign(leadId)).toMatchObject({ status: 409, body: { error: expect.stringContaining('Please try again') } });
        expectZohoSent(1, 'MEMBERSHIP', 1);
        expect(recallRequest.mock.calls).toEqual([['tok', REQUEST(1)]]);
        expect(await row(renewalId)).toMatchObject({ ...NOTHING_STORED, agreementVersion: null });

        expect((await sign(leadId)).status).toBe(200);
        expectZohoSent(2, 'MEMBERSHIP', 2);
        expect(await row(renewalId)).toMatchObject({ zohoEnvelopeId: REQUEST(2), ...recorded('MEMBERSHIP', 2) });
    });

    it('raised minimum: does the same for an adult\'s own agreement', async () => {
        const { householdId } = await renewingHousehold();
        const adult = await fixtureClient.person.create({ data: { email: `adult-${TAG}@example.com`, name: 'adult', householdId, isDeclaredAdult: true } });
        const own = await fixtureClient.orgMembershipProcess.create({
            data: { kind: 'PERSON_AGREEMENT', subjectPersonId: adult.id, membershipYear: TEST_MEMBERSHIP_YEAR, ...applicationTracks('PERSON_AGREEMENT', 'PENDING_EXTERNAL_ACTION') },
        });
        whileCreating(() => adoptSecondVersion('MEMBERSHIP', 2));

        expect((await sign(adult.id)).status).toBe(409);
        expect(recallRequest.mock.calls).toEqual([['tok', REQUEST(1)]]);
        expect(await row(own.id)).toMatchObject({ ...NOTHING_STORED, agreementVersion: null });

        expect((await sign(adult.id)).status).toBe(200);
        expectZohoSent(2, 'MEMBERSHIP', 2);
        expect(await row(own.id)).toMatchObject({ zohoEnvelopeId: REQUEST(2), ...recorded('MEMBERSHIP', 2) });
    });

    it('minimum kept: stores the request at the version it was sent', async () => {
        const { leadId, renewalId } = await renewingHousehold();
        whileCreating(() => adoptSecondVersion('MEMBERSHIP', 1));

        expect((await sign(leadId)).status).toBe(200);
        expectZohoSent(1, 'MEMBERSHIP', 1);
        expect(recallRequest).not.toHaveBeenCalled();
        expect(await row(renewalId)).toMatchObject({ zohoEnvelopeId: REQUEST(1), ...recorded('MEMBERSHIP', 1) });
    });

    it('the store waits for a raise already under way, then refuses the older version', async () => {
        const { leadId, renewalId } = await renewingHousehold();
        const raise = new Client({ connectionString: process.env.DATABASE_URL });
        await raise.connect();
        try {
            await raise.query('BEGIN');
            await raise.query("SELECT pg_advisory_xact_lock(hashtext('agreement-minimum:MEMBERSHIP'))");
            const signing = sign(leadId);
            await waitForBlocked(raise);
            await raise.query(
                `INSERT INTO "AgreementDocumentVersion" (document, version, "s3Key", sha256, "byteSize", "pageCount", "minimumVersion", "adoptedById")
                 VALUES ('MEMBERSHIP', 2, 'agreements/membership/2.pdf', 'm2', 1, 1, 2, $1)`,
                [boardId],
            );
            await raise.query('COMMIT');
            expect((await signing).status).toBe(409);
        } finally {
            await raise.end();
        }
        expect(recallRequest.mock.calls).toEqual([['tok', REQUEST(1)]]);
        expect(await row(renewalId)).toMatchObject(NOTHING_STORED);
    });
});

describe('a raised Key Volunteer minimum archives the agreement being signed', () => {
    async function keyVolunteer() {
        const { id } = await person('kv', ['KEY_VOLUNTEER']);
        const stale = await fixtureClient.orgMembershipProcess.create({
            data: { kind: 'KEY_VOLUNTEER_AGREEMENT', subjectPersonId: id, ...applicationTracks('KEY_VOLUNTEER_AGREEMENT', 'PENDING_EXTERNAL_ACTION'), agreementVersion: 1 },
        });
        return { id, staleId: stale.id };
    }

    // Raised before the claim, the current version is already the new one when the file loads.
    it.each([
        ['during the create', 1, whileCreating],
        ['before the claim', 2, (raise: () => Promise<unknown>) => { getAccessToken.mockImplementationOnce(async () => { await raise(); return 'tok'; }); }],
    ])('%s: stores nothing on it, and the next "Sign" signs the reopened one', async (_when, firstSent, arrange) => {
        const { id, staleId } = await keyVolunteer();
        arrange(() => adoptSecondVersion('KEY_VOLUNTEER', 2));

        await expect(startKeyVolunteerSigning(id)).rejects.toMatchObject({ code: 'wrong_phase', message: expect.stringContaining('Please try again') });
        expectZohoSent(1, 'KEY_VOLUNTEER', firstSent);
        expect(recallRequest.mock.calls).toEqual([['tok', REQUEST(1)]]);
        expect(await row(staleId)).toMatchObject({ status: 'ARCHIVED', zohoEnvelopeId: null, zohoActionId: null });

        await startKeyVolunteerSigning(id);
        expectZohoSent(2, 'KEY_VOLUNTEER', 2);
        const reopened = await prisma.orgMembershipProcess.findFirstOrThrow({ where: { kind: 'KEY_VOLUNTEER_AGREEMENT', subjectPersonId: id, status: 'PENDING_EXTERNAL_ACTION' } });
        expect(reopened).toMatchObject({ zohoEnvelopeId: REQUEST(2), ...recorded('KEY_VOLUNTEER', 2) });
    });
});

/** Waits until another backend of this database is waiting on a lock. */
async function waitForBlocked(holder: Client) {
    for (let i = 0; i < 80; i++) {
        // Postgres caches pg_stat_activity for the transaction unless the snapshot is cleared.
        await holder.query('SELECT pg_stat_clear_snapshot()');
        const { rows } = await holder.query<{ blocked: number }>(
            `SELECT count(*)::int AS blocked FROM pg_stat_activity
             WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'`,
        );
        if (rows[0].blocked >= 1) return;
        await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('Never saw a backend waiting on a lock.');
}
