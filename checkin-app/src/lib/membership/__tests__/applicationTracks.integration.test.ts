/**
 * @jest-environment node
 */
import fs from 'fs';
import path from 'path';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import type { CheckGate, OrgMembershipProcessKind, Prisma } from '@/generated/prisma/client';
import { deriveStatus, type TrackColumn, type TrackRow } from '@/lib/membership/derivation';
import { deleteMembershipsWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';

/**
 * The generated status against the rule table over every combination of track columns,
 * and the migration's own backfill, extracted between its markers, against rows in the
 * shapes today's code writes.
 */
const MIGRATIONS = path.join(__dirname, '../../../../prisma/migrations');
const TRACKS = { file: '20261215100100_application_tracks', marker: 'TRACKS BACKFILL' };
const ACTIVATED = { file: '20261218140000_application_activated_at', marker: 'ACTIVATED BACKFILL' };
const REVERSED = { file: '20261218140100_application_payment_reversed_at', marker: 'REVERSED BACKFILL' };
const TAG = 'application-tracks-test';

const KINDS: readonly OrgMembershipProcessKind[] = ['INITIAL', 'RENEWAL', 'PERSON_BG', 'PERSON_AGREEMENT', 'KEY_VOLUNTEER_AGREEMENT', 'MEMBERSHIP_RESIGN'];
const GATES: readonly CheckGate[] = ['NOT_STARTED', 'UNDERWAY', 'CLEARED', 'BLOCKED'];
const COLUMNS: readonly TrackColumn[] = ['archivedAt', 'blockedAt', 'bgClearedAt', 'contractSignedAt', 'refundOwedAt', 'submittedAt', 'paidAt', 'activatedAt', 'paymentReversedAt'];
const AT = new Date('2026-09-01T12:00:00Z');
const dated = (set: boolean) => (set ? AT : null);

function backfillStatements(backfill: { file: string; marker: string }): string[] {
    const sql = fs.readFileSync(path.join(MIGRATIONS, backfill.file, 'migration.sql'), 'utf8');
    const block = sql.split(`-- >>> ${backfill.marker} START`)[1].split(`-- >>> ${backfill.marker} END`)[0];
    const code = block.split('\n').filter((line) => !line.trim().startsWith('--')).join('\n');
    return code.split(';').map((s) => s.trim()).filter((s) => s.length > 0);
}

async function runBackfill(backfill = TRACKS): Promise<void> {
    await prisma.$transaction(async (tx) => {
        for (const stmt of backfillStatements(backfill)) await tx.$executeRawUnsafe(stmt);
    }, { timeout: 60_000 });
}

let seq = 0;

async function household(membershipStatus: 'NONE' | 'ACTIVE' | 'DENIED' = 'NONE') {
    const n = seq++;
    const home = await prisma.household.create({ data: { name: `${TAG} ${n}` } });
    const lead = await fixtureClient.person.create({ data: { name: `Lead ${n}`, email: `lead-${n}-${TAG}@example.com`, householdId: home.id, isHouseholdLead: true } });
    const membership = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: home.id, status: membershipStatus } });
    return { householdId: home.id, membershipId: membership.id, personId: lead.id };
}

async function wipe() {
    const households = await prisma.household.findMany({ where: { name: { startsWith: TAG } }, select: { id: true } });
    const ids = households.map((h) => h.id);
    const people = (await prisma.person.findMany({ where: { email: { contains: TAG } }, select: { id: true } })).map((p) => p.id);
    const processWhere: Prisma.OrgMembershipProcessWhereInput = {
        OR: [{ orgMembership: { householdId: { in: ids } } }, { subjectPersonId: { in: people } }, { requestedForHouseholdId: { in: ids } }],
    };
    const processIds = (await prisma.orgMembershipProcess.findMany({ where: processWhere, select: { id: true } })).map((p) => p.id);
    const membershipIds = (await prisma.orgMembership.findMany({ where: { householdId: { in: ids } }, select: { id: true } })).map((m) => m.id);
    await prisma.auditLog.deleteMany({
        where: {
            OR: [
                { tableName: 'OrgMembershipProcess', affectedEntityId: { in: processIds } },
                { tableName: 'OrgMembership', affectedEntityId: { in: membershipIds } },
            ],
        },
    });
    await prisma.orderReversal.deleteMany({ where: { shopifyOrderId: { startsWith: TAG } } });
    await deleteProcessesWithDependents(fixtureClient, { where: { id: { in: processIds } } });
    await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: ids } });
    await prisma.person.deleteMany({ where: { id: { in: people } } });
    await prisma.household.deleteMany({ where: { id: { in: ids } } });
}

beforeEach(wipe);
afterAll(async () => {
    await wipe();
    await prisma.$disconnect();
});

describe('derivedStatus', () => {
    it('agrees with the rule table on every combination of track columns, gate and kind', async () => {
        const { membershipId, personId } = await household();
        const rows: TrackRow[] = [];
        for (const kind of KINDS) {
            for (const checkGate of GATES) {
                for (let mask = 0; mask < 1 << COLUMNS.length; mask++) {
                    const on = (c: TrackColumn) => (mask & (1 << COLUMNS.indexOf(c))) !== 0;
                    rows.push({
                        kind,
                        checkGate,
                        archivedAt: on('archivedAt'),
                        blockedAt: on('blockedAt'),
                        bgClearedAt: on('bgClearedAt'),
                        contractSignedAt: on('contractSignedAt'),
                        refundOwedAt: on('refundOwedAt'),
                        submittedAt: on('submittedAt'),
                        paidAt: on('paidAt'),
                        activatedAt: on('activatedAt'),
                        paymentReversedAt: on('paymentReversedAt'),
                    });
                }
            }
        }
        const ownerOf = (kind: OrgMembershipProcessKind) =>
            kind === 'INITIAL' || kind === 'RENEWAL' || kind === 'MEMBERSHIP_RESIGN' ? { orgMembershipId: membershipId } : { subjectPersonId: personId };
        // Stored as ARCHIVED so no row is in flight for the one-open-application indexes.
        const data = rows.map((r): Prisma.OrgMembershipProcessCreateManyInput => ({
            kind: r.kind,
            status: 'ARCHIVED',
            membershipYear: 2026,
            checkGate: r.checkGate,
            ...ownerOf(r.kind),
            archivedAt: dated(r.archivedAt),
            blockedAt: dated(r.blockedAt),
            bgClearedAt: dated(r.bgClearedAt),
            contractSignedAt: dated(r.contractSignedAt),
            refundOwedAt: dated(r.refundOwedAt),
            submittedAt: dated(r.submittedAt),
            paidAt: dated(r.paidAt),
            activatedAt: dated(r.activatedAt),
            paymentReversedAt: dated(r.paymentReversedAt),
        }));
        const BATCH = 500;
        for (let i = 0; i < data.length; i += BATCH) await prisma.orgMembershipProcess.createMany({ data: data.slice(i, i + BATCH) });
        // Ids follow insertion order, so the rows read back in the order they were built.
        const created = await prisma.orgMembershipProcess.findMany({
            where: { OR: [{ orgMembershipId: membershipId }, { subjectPersonId: personId }] },
            orderBy: { id: 'asc' },
            select: { derivedStatus: true },
        });
        const mismatches = rows.filter((r, i) => created[i].derivedStatus !== deriveStatus(r));
        expect(mismatches).toEqual([]);
        expect(created).toHaveLength(KINDS.length * GATES.length * (1 << COLUMNS.length));
    }, 120_000);
});

describe('the migration backfill', () => {
    const at = (iso: string) => new Date(`2026-${iso}Z`);

    async function audit(processId: number, actorId: number, timestamp: Date, oldData: Prisma.InputJsonValue, newData: Prisma.InputJsonValue) {
        await prisma.auditLog.create({ data: { actorId, action: 'EDIT', tableName: 'OrgMembershipProcess', affectedEntityId: processId, timestamp, oldData, newData } });
    }

    const tracks = (id: number) =>
        prisma.orgMembershipProcess.findUniqueOrThrow({
            where: { id },
            select: { status: true, derivedStatus: true, submittedAt: true, refundOwedAt: true, checkGate: true, blockedAt: true, archivedAt: true, archivedReason: true, contractSignedAt: true },
        });

    it('gives a household application its tracks so its derived step matches the stored one', async () => {
        const h = await household();
        const paying = await prisma.orgMembershipProcess.create({
            data: { orgMembershipId: h.membershipId, kind: 'INITIAL', status: 'PENDING_PAYMENT', membershipYear: 2026, contractSignedAt: at('08-03T00:00:00'), createdAt: at('08-01T00:00:00'), stageEnteredAt: at('08-04T00:00:00') },
        });
        await audit(paying.id, h.personId, at('08-02T00:00:00'), { status: 'INTAKE' }, { status: 'PENDING_EXTERNAL_ACTION' });
        const renewal = await household('ACTIVE');
        const active = await prisma.orgMembershipProcess.create({
            data: { orgMembershipId: renewal.membershipId, kind: 'RENEWAL', status: 'ACTIVE', membershipYear: 2026, contractSignedAt: AT, paidAt: AT, bgClearedAt: AT, createdAt: at('07-01T00:00:00') },
        });
        const fresh = await household();
        const intake = await prisma.orgMembershipProcess.create({ data: { orgMembershipId: fresh.membershipId, kind: 'INITIAL', status: 'INTAKE', membershipYear: 2026 } });

        await runBackfill();

        expect(await tracks(paying.id)).toMatchObject({ derivedStatus: 'PENDING_PAYMENT', submittedAt: at('08-02T00:00:00'), checkGate: 'UNDERWAY' });
        expect(await tracks(active.id)).toMatchObject({ derivedStatus: 'ACTIVE', submittedAt: at('07-01T00:00:00'), checkGate: 'CLEARED' });
        expect(await tracks(intake.id)).toMatchObject({ derivedStatus: 'INTAKE', submittedAt: null, checkGate: 'NOT_STARTED' });
    });

    it('tells a check review block from a legacy household block', async () => {
        const byReview = await household();
        const reviewBlocked = await prisma.orgMembershipProcess.create({
            data: { orgMembershipId: byReview.membershipId, kind: 'INITIAL', status: 'BLOCKED', membershipYear: 2026, stageEnteredAt: at('08-05T00:00:00') },
        });
        await audit(reviewBlocked.id, byReview.personId, at('08-02T00:00:00'), { status: 'INTAKE' }, { status: 'PENDING_EXTERNAL_ACTION' });
        await audit(reviewBlocked.id, byReview.personId, at('08-05T00:00:00'), { status: 'PENDING_EXTERNAL_ACTION' }, { status: 'BLOCKED', reason: 'check review rejected' });
        const legacy = await household();
        const legacyBlocked = await prisma.orgMembershipProcess.create({
            data: { orgMembershipId: legacy.membershipId, kind: 'INITIAL', status: 'BLOCKED', membershipYear: 2026, stageEnteredAt: at('06-01T00:00:00') },
        });

        await runBackfill();

        expect(await tracks(reviewBlocked.id)).toMatchObject({ derivedStatus: 'BLOCKED', checkGate: 'BLOCKED', blockedAt: null, submittedAt: at('08-02T00:00:00') });
        expect(await tracks(legacyBlocked.id)).toMatchObject({ derivedStatus: 'BLOCKED', blockedAt: at('06-01T00:00:00'), submittedAt: null });
    });

    it('records when and why an application or review closed', async () => {
        const h = await household();
        const denied = await prisma.orgMembershipProcess.create({
            data: { orgMembershipId: h.membershipId, kind: 'INITIAL', status: 'ARCHIVED', archivedFromStatus: 'PENDING_PAYMENT', membershipYear: 2025, stageEnteredAt: at('05-01T00:00:00') },
        });
        await audit(denied.id, h.personId, at('05-01T00:00:00'), { status: 'PENDING_PAYMENT' }, { status: 'ARCHIVED', reason: 'household denied' });
        const byBoard = await prisma.orgMembershipProcess.create({
            data: { orgMembershipId: h.membershipId, kind: 'RENEWAL', status: 'ARCHIVED', archivedFromStatus: 'PENDING_RENEWAL', membershipYear: 2026, stageEnteredAt: at('05-02T00:00:00') },
        });
        await audit(byBoard.id, h.personId, at('05-02T00:00:00'), { status: 'PENDING_RENEWAL' }, { status: 'ARCHIVED' });
        const wrongPerson = await prisma.orgMembershipProcess.create({
            data: { kind: 'PERSON_BG', subjectPersonId: h.personId, status: 'ARCHIVED', archivedFromStatus: 'BLOCKED', stageEnteredAt: at('05-03T00:00:00') },
        });
        await audit(wrongPerson.id, h.personId, at('05-03T00:00:00'), { status: 'BLOCKED' }, { status: 'ARCHIVED', action: 'closed: opened for the wrong person' });

        await runBackfill();

        expect(await tracks(denied.id)).toMatchObject({ derivedStatus: 'ARCHIVED', archivedAt: at('05-01T00:00:00'), archivedReason: 'DENIAL', submittedAt: expect.any(Date) });
        expect(await tracks(byBoard.id)).toMatchObject({ derivedStatus: 'ARCHIVED', archivedReason: 'BOARD', submittedAt: null });
        expect(await tracks(wrongPerson.id)).toMatchObject({ derivedStatus: 'ARCHIVED', archivedReason: 'WRONG_PERSON', blockedAt: expect.any(Date) });
    });

    it('owes the refund on a denied household paid open application, from the denial', async () => {
        const h = await household('DENIED');
        const paid = await prisma.orgMembershipProcess.create({
            data: { orgMembershipId: h.membershipId, kind: 'INITIAL', status: 'PENDING_BG_CLEARANCE', membershipYear: 2026, contractSignedAt: AT, paidAt: AT },
        });
        await prisma.auditLog.create({
            data: { actorId: h.personId, action: 'EDIT', tableName: 'OrgMembership', affectedEntityId: h.membershipId, timestamp: at('09-10T00:00:00'), oldData: { status: 'NONE' }, newData: { status: 'DENIED' } },
        });

        await runBackfill();

        expect(await tracks(paid.id)).toMatchObject({ status: 'PENDING_BG_CLEARANCE', derivedStatus: 'PENDING_REFUND', refundOwedAt: at('09-10T00:00:00') });
    });

    it('gives a check review its block', async () => {
        const h = await household();
        const blocked = await prisma.orgMembershipProcess.create({
            data: { kind: 'PERSON_BG', subjectPersonId: h.personId, status: 'BLOCKED', stageEnteredAt: at('04-01T00:00:00') },
        });

        await runBackfill();

        expect(await tracks(blocked.id)).toMatchObject({ derivedStatus: 'BLOCKED', blockedAt: at('04-01T00:00:00') });
    });

    it('leaves a signed agreement with no signing time as it is, for the drift report to list', async () => {
        const h = await household();
        const undated = await prisma.orgMembershipProcess.create({ data: { kind: 'PERSON_AGREEMENT', subjectPersonId: h.personId, status: 'ACTIVE', membershipYear: 2026 } });
        await audit(undated.id, h.personId, at('03-01T00:00:00'), { status: 'PENDING_EXTERNAL_ACTION' }, { status: 'ACTIVE' });

        await runBackfill();

        expect(await tracks(undated.id)).toMatchObject({ status: 'ACTIVE', derivedStatus: 'PENDING_EXTERNAL_ACTION', contractSignedAt: null });
    });
});

describe('the activation and reversal backfills', () => {
    const at = (iso: string) => new Date(`2026-${iso}Z`);
    const facts = (id: number) =>
        prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id }, select: { status: true, derivedStatus: true, activatedAt: true, paymentReversedAt: true } });

    it('dates an active application from its latest entry into ACTIVE, else from when it reached its step', async () => {
        const audited = await household('ACTIVE');
        const reactivated = await prisma.orgMembershipProcess.create({
            data: { orgMembershipId: audited.membershipId, kind: 'RENEWAL', status: 'ACTIVE', membershipYear: 2026, submittedAt: AT, contractSignedAt: AT, paidAt: AT, checkGate: 'NOT_STARTED', stageEnteredAt: at('09-01T00:00:00') },
        });
        const entry = (timestamp: Date, from: string, to: string) =>
            prisma.auditLog.create({ data: { actorId: audited.personId, action: 'EDIT', tableName: 'OrgMembershipProcess', affectedEntityId: reactivated.id, timestamp, oldData: { status: from }, newData: { status: to } } });
        await entry(at('07-01T00:00:00'), 'PENDING_PAYMENT', 'ACTIVE');
        await entry(at('07-05T00:00:00'), 'ACTIVE', 'ACTIVE');
        await entry(at('08-01T00:00:00'), 'PENDING_BG_CLEARANCE', 'ACTIVE');
        const unaudited = await household('ACTIVE');
        const legacy = await prisma.orgMembershipProcess.create({
            data: { orgMembershipId: unaudited.membershipId, kind: 'INITIAL', status: 'ACTIVE', membershipYear: 2026, submittedAt: AT, contractSignedAt: AT, paidAt: AT, stageEnteredAt: at('06-01T00:00:00') },
        });
        const waiting = await household();
        const open = await prisma.orgMembershipProcess.create({
            data: { orgMembershipId: waiting.membershipId, kind: 'INITIAL', status: 'PENDING_PAYMENT', membershipYear: 2026, submittedAt: AT, contractSignedAt: AT, checkGate: 'UNDERWAY' },
        });

        await runBackfill(ACTIVATED);

        // Its gate fell below CLEARED after it activated; activatedAt keeps it ACTIVE.
        expect(await facts(reactivated.id)).toMatchObject({ derivedStatus: 'ACTIVE', activatedAt: at('08-01T00:00:00') });
        expect(await facts(legacy.id)).toMatchObject({ derivedStatus: 'ACTIVE', activatedAt: at('06-01T00:00:00') });
        expect(await facts(open.id)).toMatchObject({ derivedStatus: 'PENDING_PAYMENT', activatedAt: null });
    });

    it('marks a paid application whose order the reversal ledger holds, and holds it at clearance', async () => {
        const h = await household();
        const order = `${TAG}-reversed`;
        await prisma.orderReversal.create({ data: { shopifyOrderId: order, kind: 'CHARGEBACK', recordedAt: at('09-02T00:00:00') } });
        const held = await prisma.orgMembershipProcess.create({
            data: { orgMembershipId: h.membershipId, kind: 'INITIAL', status: 'PENDING_BG_CLEARANCE', membershipYear: 2026, submittedAt: AT, contractSignedAt: AT, paidAt: AT, checkGate: 'CLEARED', shopifyOrderId: order },
        });
        const other = await household();
        const unpaid = await prisma.orgMembershipProcess.create({
            data: { orgMembershipId: other.membershipId, kind: 'INITIAL', status: 'PENDING_PAYMENT', membershipYear: 2026, submittedAt: AT, contractSignedAt: AT, checkGate: 'CLEARED', shopifyOrderId: order },
        });

        await runBackfill(REVERSED);

        expect(await facts(held.id)).toMatchObject({ status: 'PENDING_BG_CLEARANCE', derivedStatus: 'PENDING_BG_CLEARANCE', paymentReversedAt: at('09-02T00:00:00') });
        expect(await facts(unpaid.id)).toMatchObject({ derivedStatus: 'PENDING_PAYMENT', paymentReversedAt: null });
    });
});
