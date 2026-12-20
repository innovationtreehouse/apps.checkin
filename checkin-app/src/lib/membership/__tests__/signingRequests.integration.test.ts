/**
 * @jest-environment node
 */
import fs from 'fs';
import path from 'path';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { personActor, systemActor, type AuditActor } from '@/lib/auditActor';
import type { OrgMembershipProcess, OrgMembershipProcessKind, Prisma, SigningRequest } from '@/generated/prisma/client';
import { deleteMembershipsWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';

/**
 * The migration's copy of signing state into SigningRequest, extracted between its
 * markers and run against rows in the shapes today's code writes.
 */
const MIGRATION_SQL = path.join(__dirname, '../../../../prisma/migrations/20261216100100_signing_requests/migration.sql');
const TAG = 'signing-requests-test';
const AGREEMENT_KINDS: readonly OrgMembershipProcessKind[] = ['PERSON_AGREEMENT', 'KEY_VOLUNTEER_AGREEMENT', 'MEMBERSHIP_RESIGN'];
const at = (iso: string) => new Date(`2026-${iso}Z`);

function backfillStatements(): string[] {
    const block = fs.readFileSync(MIGRATION_SQL, 'utf8').split('-- >>> SIGNING BACKFILL START')[1].split('-- >>> SIGNING BACKFILL END')[0];
    const code = block.split('\n').filter((line) => !line.trim().startsWith('--')).join('\n');
    return code.split(';').map((s) => s.trim()).filter((s) => s.length > 0);
}

async function runBackfill(): Promise<void> {
    await prisma.$transaction(async (tx) => {
        for (const stmt of backfillStatements()) await tx.$executeRawUnsafe(stmt);
    }, { timeout: 60_000 });
}

let seq = 0;

async function household() {
    const n = seq++;
    const home = await prisma.household.create({ data: { name: `${TAG} ${n}` } });
    const lead = await fixtureClient.person.create({ data: { name: `Lead ${n}`, email: `lead-${n}-${TAG}@example.com`, householdId: home.id, isHouseholdLead: true } });
    const adult = await fixtureClient.person.create({ data: { name: `Adult ${n}`, email: `adult-${n}-${TAG}@example.com`, householdId: home.id } });
    const membership = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: home.id, status: 'ACTIVE' } });
    return { membershipId: membership.id, leadId: lead.id, adultId: adult.id };
}

async function closeAudit(processId: number, newData: Prisma.InputJsonObject, actor: AuditActor) {
    await prisma.auditLog.create({
        data: { ...actor, action: 'EDIT', tableName: 'OrgMembershipProcess', affectedEntityId: processId, oldData: { status: 'PENDING_EXTERNAL_ACTION' }, newData: { status: 'ARCHIVED', ...newData } },
    });
}

async function wipe() {
    const ids = (await prisma.household.findMany({ where: { name: { startsWith: TAG } }, select: { id: true } })).map((h) => h.id);
    const people = (await prisma.person.findMany({ where: { email: { contains: TAG } }, select: { id: true } })).map((p) => p.id);
    const membershipIds = (await prisma.orgMembership.findMany({ where: { householdId: { in: ids } }, select: { id: true } })).map((m) => m.id);
    const processIds = (await prisma.orgMembershipProcess.findMany({
        where: { OR: [{ orgMembershipId: { in: membershipIds } }, { subjectPersonId: { in: people } }] },
        select: { id: true },
    })).map((p) => p.id);
    await prisma.auditLog.deleteMany({ where: { tableName: 'OrgMembershipProcess', affectedEntityId: { in: processIds } } });
    await deleteProcessesWithDependents(fixtureClient, { where: { id: { in: processIds } } });
    await prisma.signingRequest.deleteMany({
        where: { OR: [{ id: { in: processIds } }, { orgMembershipId: { in: membershipIds } }, { subjectPersonId: { in: people } }] },
    });
    await deleteMembershipsWithDependents(fixtureClient, { id: { in: membershipIds } });
    await prisma.person.deleteMany({ where: { id: { in: people } } });
    await prisma.household.deleteMany({ where: { id: { in: ids } } });
}

beforeEach(wipe);
afterAll(async () => {
    await wipe();
    await prisma.$disconnect();
});

/** The request a row's signing columns copy to, as the migration maps them. */
function expectedCopy(p: OrgMembershipProcess) {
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
        createdAt: p.createdAt,
    };
}

const requestOf = (id: number) => prisma.signingRequest.findUniqueOrThrow({ where: { id } });

/** An adult agreement and a household re-sign carry the year they are for; a Key Volunteer agreement carries none. */
const yearFor = (kind: OrgMembershipProcessKind) => (kind === 'KEY_VOLUNTEER_AGREEMENT' ? {} : { membershipYear: 2026 });

describe('the agreement copy', () => {
    it('copies every agreement row under its own id, column for column', async () => {
        const h = await household();
        const shapes: Prisma.OrgMembershipProcessCreateManyInput[] = [
            // A Key Volunteer agreement opened at a version, not yet sent; today's code also names the household.
            { kind: 'KEY_VOLUNTEER_AGREEMENT', subjectPersonId: h.adultId, orgMembershipId: h.membershipId, status: 'PENDING_EXTERNAL_ACTION', agreementVersion: 2 },
            // Sent and claimed through the signing service.
            {
                kind: 'KEY_VOLUNTEER_AGREEMENT', subjectPersonId: h.leadId, status: 'PENDING_EXTERNAL_ACTION', agreementVersion: 2, agreementSha256: 'ab'.repeat(32),
                zohoEnvelopeId: `${TAG}-env-1`, zohoActionId: 'act-1', zohoSignerPersonId: h.leadId, zohoClaimedAt: at('03-01T10:00:00'), signatureSource: 'ZOHO',
            },
            // A re-sign signed through the signing service.
            {
                kind: 'MEMBERSHIP_RESIGN', orgMembershipId: h.membershipId, status: 'ACTIVE', membershipYear: 2026, agreementVersion: 3,
                zohoEnvelopeId: `${TAG}-env-2`, zohoActionId: 'act-2', zohoSignerPersonId: h.leadId, zohoClaimedAt: at('03-02T10:00:00'),
                contractSignedAt: at('03-02T11:00:00'), signatureSource: 'ZOHO',
            },
            // An adult's agreement the Board recorded on paper.
            { kind: 'PERSON_AGREEMENT', subjectPersonId: h.adultId, status: 'ACTIVE', membershipYear: 2026, contractSignedAt: at('03-03T00:00:00'), signatureSource: 'BOARD_RECORDED' },
        ];
        const rows = [];
        for (const data of shapes) rows.push(await prisma.orgMembershipProcess.create({ data }));

        await runBackfill();

        for (const row of rows) {
            const request = await requestOf(row.id);
            expect(request).toMatchObject({ ...expectedCopy(row), stageEnteredAt: row.stageEnteredAt, archivedAt: null, archivedReason: null });
        }
    });

    it('gives each agreement the status its old row has, for every agreement state', async () => {
        const h = await household();
        const cases: { kind: OrgMembershipProcessKind; status: 'PENDING_EXTERNAL_ACTION' | 'ACTIVE' | 'ARCHIVED'; signed: boolean }[] = [];
        for (const kind of AGREEMENT_KINDS) {
            cases.push({ kind, status: 'PENDING_EXTERNAL_ACTION', signed: false });
            cases.push({ kind, status: 'ACTIVE', signed: true });
            cases.push({ kind, status: 'ARCHIVED', signed: false });
        }
        const owner = (kind: OrgMembershipProcessKind) => (kind === 'MEMBERSHIP_RESIGN' ? { orgMembershipId: h.membershipId } : { subjectPersonId: h.adultId });
        const created = [];
        for (const c of cases) {
            const row = await prisma.orgMembershipProcess.create({
                data: { kind: c.kind, ...owner(c.kind), ...yearFor(c.kind), status: c.status, contractSignedAt: c.signed ? at('04-01T00:00:00') : null, ...(c.status === 'ARCHIVED' ? { archivedFromStatus: 'PENDING_EXTERNAL_ACTION' } : {}) },
            });
            created.push(row);
        }

        await runBackfill();

        const mismatches = [];
        for (const row of created) {
            const request = await requestOf(row.id);
            if (request.status !== row.status) mismatches.push({ kind: row.kind, old: row.status, copied: request.status });
        }
        expect(mismatches).toEqual([]);
    });

    it('copies a signed agreement with no signing time as it is, so it derives as unsigned', async () => {
        const h = await household();
        const undated = await prisma.orgMembershipProcess.create({ data: { kind: 'PERSON_AGREEMENT', subjectPersonId: h.adultId, status: 'ACTIVE', membershipYear: 2026 } });

        await runBackfill();

        expect(await requestOf(undated.id)).toMatchObject({ status: 'PENDING_EXTERNAL_ACTION', contractSignedAt: null, archivedAt: null });
    });

    it('names why each closed agreement closed, from its latest close', async () => {
        const h = await household();
        const closed = async (kind: OrgMembershipProcessKind, audit: Prisma.InputJsonObject, actor: AuditActor = personActor(h.leadId)) => {
            const owner = kind === 'MEMBERSHIP_RESIGN' ? { orgMembershipId: h.membershipId } : { subjectPersonId: h.adultId };
            const row = await prisma.orgMembershipProcess.create({
                data: { kind, ...owner, ...yearFor(kind), status: 'ARCHIVED', archivedFromStatus: 'PENDING_EXTERNAL_ACTION', stageEnteredAt: at('05-01T00:00:00') },
            });
            await closeAudit(row.id, audit, actor);
            return row.id;
        };
        const recalled = await closed('KEY_VOLUNTEER_AGREEMENT', { reason: 'Key Volunteer role removed' });
        const raised = await closed('KEY_VOLUNTEER_AGREEMENT', { reason: 'Key Volunteer agreement version 3 adopted with minimum 3' });
        const minimum = await closed('KEY_VOLUNTEER_AGREEMENT', { reason: 'Key Volunteer agreement minimum changed to 4' });
        const coveredBySignature = await closed('MEMBERSHIP_RESIGN', { reason: 'Household application 123 signed' });
        const merged = await closed('KEY_VOLUNTEER_AGREEMENT', { reason: 'duplicate Key Volunteer agreement resolved by participant merge', survivorProcessId: 1 });
        const mergedSigned = await closed('KEY_VOLUNTEER_AGREEMENT', { reason: 'open Key Volunteer agreement superseded by a signed current one on participant merge', survivorProcessId: 1 });
        const lead = await closed('PERSON_AGREEMENT', { subjectPersonId: h.adultId }, systemActor('system:person-agreement-close-on-lead'));
        const yearEnd = await closed('PERSON_AGREEMENT', { membershipYear: 2025, reason: 'closed unsigned at the end of 2025-2026' });
        const board = await closed('PERSON_AGREEMENT', {});
        const noAudit = await prisma.orgMembershipProcess.create({
            data: { kind: 'PERSON_AGREEMENT', subjectPersonId: h.adultId, status: 'ARCHIVED', membershipYear: 2026, stageEnteredAt: at('05-02T00:00:00') },
        });

        await runBackfill();

        const reasons = await prisma.signingRequest.findMany({
            where: { id: { in: [recalled, raised, minimum, coveredBySignature, merged, mergedSigned, lead, yearEnd, board, noAudit.id] } },
            select: { id: true, archivedReason: true, archivedAt: true, status: true },
        });
        const reasonOf = (id: number) => reasons.find((r) => r.id === id)?.archivedReason;
        expect({
            recalled: reasonOf(recalled), raised: reasonOf(raised), minimum: reasonOf(minimum), coveredBySignature: reasonOf(coveredBySignature),
            merged: reasonOf(merged), mergedSigned: reasonOf(mergedSigned), lead: reasonOf(lead), yearEnd: reasonOf(yearEnd), board: reasonOf(board), noAudit: reasonOf(noAudit.id),
        }).toEqual({
            recalled: 'RECALL', raised: 'SUPERSEDED', minimum: 'SUPERSEDED', coveredBySignature: 'SUPERSEDED',
            merged: 'MERGE', mergedSigned: 'MERGE', lead: 'LEAD', yearEnd: 'YEAR_ENDED', board: 'BOARD', noAudit: 'BOARD',
        });
        // A close the track columns have not caught up with takes its time from the stage stamp.
        expect(reasons.find((r) => r.id === noAudit.id)).toMatchObject({ status: 'ARCHIVED', archivedAt: at('05-02T00:00:00') });
    });

    it('leaves an agreement reopened since its close open', async () => {
        const h = await household();
        const reopened = await prisma.orgMembershipProcess.create({
            data: { kind: 'PERSON_AGREEMENT', subjectPersonId: h.adultId, status: 'PENDING_EXTERNAL_ACTION', membershipYear: 2026, archivedAt: at('05-03T00:00:00'), archivedReason: 'BOARD' },
        });

        await runBackfill();

        expect(await requestOf(reopened.id)).toMatchObject({ status: 'PENDING_EXTERNAL_ACTION', archivedAt: null, archivedReason: null });
    });
});

describe('the application requests', () => {
    const application = (membershipId: number, data: Partial<Prisma.OrgMembershipProcessCreateManyInput>) =>
        prisma.orgMembershipProcess.create({ data: { orgMembershipId: membershipId, kind: 'INITIAL', status: 'INTAKE', membershipYear: 2026, ...data } });

    it('opens a request of its own for every open household application, with an id no process row has', async () => {
        const h = await household();
        const other = await household();
        const intake = await application(h.membershipId, { createdAt: at('06-01T00:00:00') });
        const renewal = await application(other.membershipId, { kind: 'RENEWAL', status: 'PENDING_RENEWAL' });

        await runBackfill();

        const [a, b] = await Promise.all([intake.id, renewal.id].map((id) => prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id } })));
        expect(a.signingRequestId).not.toBeNull();
        expect(b.signingRequestId).not.toBeNull();
        expect(a.signingRequestId).not.toBe(b.signingRequestId);
        for (const app of [a, b]) {
            const requestId = app.signingRequestId ?? 0;
            expect(await prisma.orgMembershipProcess.findUnique({ where: { id: requestId } })).toBeNull();
            expect(await requestOf(requestId)).toMatchObject({ ...expectedCopy(app), status: 'PENDING_EXTERNAL_ACTION', archivedAt: null });
        }
        expect(await requestOf(a.signingRequestId ?? 0)).toMatchObject({ stageEnteredAt: at('06-01T00:00:00') });
    });

    it('copies an application signing state into its request', async () => {
        const h = await household();
        const other = await household();
        const sent = await application(h.membershipId, {
            status: 'PENDING_EXTERNAL_ACTION', submittedAt: at('06-02T00:00:00'), agreementVersion: 3, agreementSha256: 'cd'.repeat(32),
            zohoEnvelopeId: `${TAG}-env-3`, zohoActionId: 'act-3', zohoSignerPersonId: h.leadId, zohoClaimedAt: at('06-02T01:00:00'), signatureSource: 'ZOHO',
        });
        const active = await application(other.membershipId, {
            kind: 'RENEWAL', status: 'ACTIVE', agreementVersion: 3, zohoEnvelopeId: `${TAG}-env-4`, zohoSignerPersonId: other.leadId,
            contractSignedAt: at('06-03T00:00:00'), signatureSource: 'ZOHO', paidAt: at('06-04T00:00:00'), bgClearedAt: at('06-04T00:00:00'),
        });

        await runBackfill();

        for (const id of [sent.id, active.id]) {
            const app = await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id } });
            expect(await requestOf(app.signingRequestId ?? 0)).toMatchObject(expectedCopy(app));
        }
        const activeApp = await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: active.id } });
        expect(await requestOf(activeApp.signingRequestId ?? 0)).toMatchObject({ status: 'ACTIVE', signedById: other.leadId, stageEnteredAt: at('06-03T00:00:00') });
    });

    it('closes a closed application request with it, and opens none for a closed one with no signing data', async () => {
        const h = await household();
        const withEnvelope = await application(h.membershipId, {
            status: 'ARCHIVED', archivedFromStatus: 'PENDING_EXTERNAL_ACTION', stageEnteredAt: at('07-01T00:00:00'), zohoEnvelopeId: `${TAG}-env-5`, agreementVersion: 2,
        });
        const bare = await application(h.membershipId, { status: 'ARCHIVED', archivedFromStatus: 'INTAKE', membershipYear: 2025 });
        const review = await prisma.orgMembershipProcess.create({ data: { kind: 'PERSON_BG', subjectPersonId: h.adultId, status: 'PENDING_BG_REVIEW' } });

        await runBackfill();

        const closed = await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: withEnvelope.id } });
        expect(await requestOf(closed.signingRequestId ?? 0)).toMatchObject({
            ...expectedCopy(closed), status: 'ARCHIVED', archivedAt: at('07-01T00:00:00'), archivedReason: 'APPLICATION_CLOSED',
        });
        expect((await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: bare.id } })).signingRequestId).toBeNull();
        expect((await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: review.id } })).signingRequestId).toBeNull();
        expect(await prisma.signingRequest.findUnique({ where: { id: review.id } })).toBeNull();
    });

    it('copies nothing twice when it runs again', async () => {
        const h = await household();
        await application(h.membershipId, {});
        await prisma.orgMembershipProcess.create({ data: { kind: 'PERSON_AGREEMENT', subjectPersonId: h.adultId, status: 'PENDING_EXTERNAL_ACTION', membershipYear: 2026 } });
        const count = () => prisma.signingRequest.count({ where: { OR: [{ orgMembershipId: h.membershipId }, { subjectPersonId: h.adultId }] } });

        await runBackfill();
        const first = await count();
        await runBackfill();

        expect(first).toBe(2);
        expect(await count()).toBe(first);
    });
});

describe('SigningRequest', () => {
    it('draws its id from the application sequence when none is given', async () => {
        const h = await household();
        const before = await agreementRow();
        const request: SigningRequest = await prisma.signingRequest.create({ data: { document: 'MEMBERSHIP', orgMembershipId: h.membershipId } });
        const after = await agreementRow();

        expect(request.id).toBeGreaterThan(before.id);
        expect(after.id).toBeGreaterThan(request.id);
        expect(request.status).toBe('PENDING_EXTERNAL_ACTION');

        async function agreementRow() {
            return prisma.orgMembershipProcess.create({ data: { kind: 'PERSON_AGREEMENT', subjectPersonId: h.adultId, status: 'ARCHIVED', membershipYear: 2026 } });
        }
    });
});
