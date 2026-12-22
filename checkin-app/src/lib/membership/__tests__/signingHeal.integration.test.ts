/**
 * @jest-environment node
 */
/**
 * The signing heal over a real database: each disagreeing request seeded beside its row,
 * the sweep run, and the request found copied again and audited. A second sweep writes nothing.
 */
import type { Prisma } from '@/generated/prisma/client';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { logger } from '@/lib/logger';
import { deleteMembershipsWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';
import { scanSigningDrift } from '@/lib/membership/signingDrift';
import { DRIFT_LIBRARY, runLifecycleReconcile } from '@/lib/lifecycleDrift';
import { TEST_MEMBERSHIP_YEAR } from '@/test-helpers/membershipYear';

/** A process row whose re-copy throws, set by the failed-heal test. */
let mockFailingProcess: number | null = null;

jest.mock('@/lib/membership/signingRequestCopy', () => {
    const actual = jest.requireActual<typeof import('@/lib/membership/signingRequestCopy')>('@/lib/membership/signingRequestCopy');
    return {
        ...actual,
        copySigningToRequests: async (...args: Parameters<typeof actual.copySigningToRequests>) => {
            if (mockFailingProcess !== null && args[1].includes(mockFailingProcess)) throw new Error('copy failed');
            return actual.copySigningToRequests(...args);
        },
    };
});

const TAG = 'signing-heal-test';
const HEAL_ACTOR = 'cron:lifecycle-reconcile';
const T = new Date('2026-11-01T12:00:00Z');
const RESIGN_VERSION = 9_002;

let seq = 0;
const householdIds: number[] = [];
const processIds: number[] = [];
const requestIds: number[] = [];

type Family = { householdId: number; orgMembershipId: number; leadId: number; adultId: number };

async function family(status: 'NONE' | 'ACTIVE' = 'NONE'): Promise<Family> {
    const n = seq++;
    const household = await prisma.household.create({ data: { name: `Family ${n} ${TAG}` } });
    householdIds.push(household.id);
    const lead = await fixtureClient.person.create({
        data: { email: `lead-${n}-${TAG}@example.com`, name: 'Lead Parent', isDeclaredAdult: true, householdId: household.id },
    });
    await prisma.person.update({ where: { id: lead.id }, data: { isHouseholdLead: true } });
    const adult = await fixtureClient.person.create({
        data: { email: `adult-${n}-${TAG}@example.com`, name: 'Other Adult', isDeclaredAdult: true, householdId: household.id },
    });
    const membership = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: household.id, status } });
    return { householdId: household.id, orgMembershipId: membership.id, leadId: lead.id, adultId: adult.id };
}

/** An adult's agreement claimed by that adult, and its request unless `request` is null. */
async function agreement(
    f: Family,
    row: Partial<Prisma.OrgMembershipProcessUncheckedCreateInput> = {},
    request: Partial<Prisma.SigningRequestUncheckedCreateInput> | null = {},
): Promise<number> {
    const p = await fixtureClient.orgMembershipProcess.create({
        data: {
            kind: 'PERSON_AGREEMENT', status: 'PENDING_EXTERNAL_ACTION', subjectPersonId: f.adultId, orgMembershipId: f.orgMembershipId,
            membershipYear: TEST_MEMBERSHIP_YEAR, zohoSignerPersonId: f.adultId, zohoClaimedAt: T, ...row,
        },
    });
    processIds.push(p.id);
    requestIds.push(p.id);
    if (request !== null) {
        await fixtureClient.signingRequest.create({
            data: { id: p.id, document: 'MEMBERSHIP', subjectPersonId: p.subjectPersonId, claimedById: p.zohoSignerPersonId, zohoClaimedAt: p.zohoClaimedAt, ...request },
        });
    }
    return p.id;
}

/** A closed joining application whose own request is still open and unsigned. */
async function closedApplicationKeepingRequest(f: Family): Promise<{ id: number; requestId: number }> {
    const request = await fixtureClient.signingRequest.create({ data: { document: 'MEMBERSHIP', orgMembershipId: f.orgMembershipId } });
    requestIds.push(request.id);
    const p = await fixtureClient.orgMembershipProcess.create({
        data: {
            kind: 'INITIAL', status: 'ARCHIVED', archivedFromStatus: 'PENDING_EXTERNAL_ACTION', archivedAt: T, archivedReason: 'BOARD',
            orgMembershipId: f.orgMembershipId, membershipYear: TEST_MEMBERSHIP_YEAR, submittedAt: T, stageEnteredAt: T, signingRequestId: request.id,
        },
    });
    processIds.push(p.id);
    return { id: p.id, requestId: request.id };
}

/** A household's adopted version whose re-sign is due now, so its households owe one. */
async function resignDueNow(f: Family) {
    await fixtureClient.agreementDocumentVersion.create({
        data: {
            document: 'MEMBERSHIP', version: RESIGN_VERSION, s3Key: `${TAG}.pdf`, sha256: TAG, byteSize: 1, pageCount: 1,
            minimumVersion: RESIGN_VERSION, resignTiming: 'NOW', adoptedById: f.leadId,
        },
    });
}

/** The audit row of a close, naming its reason when it had one. */
const closeAudit = (processId: number, reason?: string) =>
    prisma.auditLog.create({
        data: {
            actorId: 0, actorSystem: `system:${TAG}`, action: 'EDIT', tableName: 'OrgMembershipProcess', affectedEntityId: processId,
            oldData: { status: 'PENDING_EXTERNAL_ACTION' }, newData: { status: 'ARCHIVED', ...(reason === undefined ? {} : { reason }) }, timestamp: T,
        },
    });

const request = (id: number) => prisma.signingRequest.findUniqueOrThrow({ where: { id } });

const healAudits = (requestId: number) =>
    prisma.auditLog.findMany({ where: { tableName: 'SigningRequest', affectedEntityId: requestId, actorSystem: HEAL_ACTOR }, orderBy: { id: 'asc' } });

async function classesOf(processId: number): Promise<string[]> {
    return (await scanSigningDrift(prisma)).filter((f) => f.processId === processId).map((f) => f.cls);
}

const stepOf = async (processId: number) => (await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: processId } })).status;

/**
 * Runs the sweep and checks the row's request was healed and audited once, and the row kept
 * its step; runs it again and checks nothing more was written. Returns the healed request.
 */
async function healOnce(processId: number, requestId: () => Promise<number>) {
    const step = await stepOf(processId);
    const summary = await runLifecycleReconcile();
    expect(summary.signingHealed['signing-request-disagrees']).toBeGreaterThanOrEqual(1);
    const id = await requestId();
    const audits = await healAudits(id);
    expect(audits).toHaveLength(1);
    expect(audits[0].newData).toEqual(expect.objectContaining({ healed: ['signing-request-disagrees'] }));
    expect(await classesOf(processId)).toEqual([]);

    const healed = await request(id);
    await runLifecycleReconcile();
    expect(await healAudits(id)).toHaveLength(1);
    expect(await request(id)).toEqual(healed);
    expect(await stepOf(processId)).toBe(step);
    return healed;
}

afterEach(async () => {
    jest.restoreAllMocks();
    mockFailingProcess = null;
    const linked = await prisma.orgMembershipProcess.findMany({ where: { id: { in: processIds } }, select: { signingRequestId: true } });
    const requests = [...requestIds, ...linked.flatMap((p) => (p.signingRequestId === null ? [] : [p.signingRequestId]))];
    await prisma.auditLog.deleteMany({
        where: {
            OR: [
                { actorSystem: `system:${TAG}` },
                { tableName: 'SigningRequest', affectedEntityId: { in: requests } },
                { tableName: 'OrgMembershipProcess', affectedEntityId: { in: processIds }, actorSystem: HEAL_ACTOR },
            ],
        },
    });
    await deleteProcessesWithDependents(fixtureClient, { where: { id: { in: processIds } } });
    await fixtureClient.signingRequest.deleteMany({ where: { id: { in: requests } } });
    await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: householdIds } });
    await fixtureClient.agreementDocumentVersion.deleteMany({ where: { document: 'MEMBERSHIP', version: RESIGN_VERSION } });
    await prisma.lifecycleDriftReport.deleteMany({});
    await prisma.problemDismissal.deleteMany({ where: { library: DRIFT_LIBRARY } });
    await fixtureClient.person.deleteMany({ where: { householdId: { in: householdIds } } });
    await prisma.household.deleteMany({ where: { id: { in: householdIds } } });
    householdIds.length = 0;
    processIds.length = 0;
    requestIds.length = 0;
});

describe('the signing heal', () => {
    it('re-copies a request whose claimer a person merge cleared', async () => {
        const f = await family();
        const id = await agreement(f, {}, { claimedById: null });
        const healed = await healOnce(id, async () => id);
        expect(healed.claimedById).toBe(f.adultId);
        const [entry] = await healAudits(id);
        expect(entry.oldData).toEqual({ claimedById: null });
    });

    it('closes an open request of a closed agreement with the reason its close audit row records', async () => {
        const id = await agreement(await family(), { status: 'ARCHIVED', archivedAt: T, archivedFromStatus: 'PENDING_EXTERNAL_ACTION' });
        await closeAudit(id, `closed unsigned at the end of ${TEST_MEMBERSHIP_YEAR}`);
        const healed = await healOnce(id, async () => id);
        expect(healed.archivedAt).toEqual(T);
        expect(healed.archivedReason).toBe('YEAR_ENDED');
    });

    it('closes it as the Board\'s when its close audit row gives no reason', async () => {
        const id = await agreement(await family(), { status: 'ARCHIVED', archivedAt: T, archivedFromStatus: 'PENDING_EXTERNAL_ACTION' });
        await closeAudit(id);
        expect((await healOnce(id, async () => id)).archivedReason).toBe('BOARD');
    });

    it('creates a missing agreement request under the row\'s id', async () => {
        const f = await family();
        const id = await agreement(f, {}, null);
        const healed = await healOnce(id, async () => id);
        expect(healed).toEqual(expect.objectContaining({ document: 'MEMBERSHIP', subjectPersonId: f.adultId, claimedById: f.adultId, archivedAt: null }));
        expect((await healAudits(id))[0].action).toBe('CREATE');
    });

    it('creates and links a missing request for an open application', async () => {
        const f = await family();
        const app = await fixtureClient.orgMembershipProcess.create({
            data: { kind: 'INITIAL', status: 'PENDING_EXTERNAL_ACTION', orgMembershipId: f.orgMembershipId, membershipYear: TEST_MEMBERSHIP_YEAR, submittedAt: T },
        });
        processIds.push(app.id);
        const linked = async () => (await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: app.id } })).signingRequestId ?? -1;
        const healed = await healOnce(app.id, linked);
        expect(healed).toEqual(expect.objectContaining({ orgMembershipId: f.orgMembershipId, subjectPersonId: null, archivedAt: null }));
    });

    it('settles a held re-sign request once the household no longer owes a re-sign', async () => {
        const { id, requestId } = await closedApplicationKeepingRequest(await family('ACTIVE'));
        const healed = await healOnce(id, async () => requestId);
        expect(healed.archivedReason).toBe('APPLICATION_CLOSED');
        expect(healed.archivedAt).not.toBeNull();
    });
});

describe('what the signing heal leaves alone', () => {
    it('leaves the Board\'s and the known classes as they are', async () => {
        const f = await family('ACTIVE');
        const defaulted = await agreement(f, { status: 'ARCHIVED', archivedAt: T }, { archivedAt: T, archivedReason: 'BOARD' });
        await resignDueNow(f);
        const held = await closedApplicationKeepingRequest(f);
        expect(await classesOf(defaulted)).toEqual(['signing-close-defaulted-board']);
        expect(await classesOf(held.id)).toEqual(['known-request-held-for-resign']);
        const before = [await request(defaulted), await request(held.requestId)];

        await runLifecycleReconcile();

        expect([await request(defaulted), await request(held.requestId)]).toEqual(before);
        expect([...(await healAudits(defaulted)), ...(await healAudits(held.requestId))]).toEqual([]);
    });

    it('skips a row in flight', async () => {
        const id = await agreement(await family(), {}, { claimedById: null });
        await prisma.auditLog.create({ data: { actorId: 0, actorSystem: `system:${TAG}`, action: 'EDIT', tableName: 'OrgMembershipProcess', affectedEntityId: id } });
        const before = await request(id);

        await runLifecycleReconcile();

        expect(await request(id)).toEqual(before);
        expect(await healAudits(id)).toEqual([]);
    });

    it('a heal that throws is logged and listed as a failed heal, and the other households are still healed', async () => {
        const failing = await agreement(await family(), {}, { claimedById: null });
        const healing = await agreement(await family(), {}, { claimedById: null });
        mockFailingProcess = failing;
        const logged = jest.spyOn(logger, 'error').mockImplementation(() => {});

        const summary = await runLifecycleReconcile();

        expect(summary.failed).toBeGreaterThanOrEqual(1);
        expect(logged).toHaveBeenCalledWith(expect.stringContaining(`${failing}`), expect.any(Error));
        expect((await request(failing)).claimedById).toBeNull();
        expect(await healAudits(failing)).toEqual([]);
        expect((await request(healing)).claimedById).not.toBeNull();
        const recorded = await prisma.lifecycleDriftReport.findMany({ where: { key: `process ${failing}` } });
        expect(recorded.map((r) => r.invariant).filter((i) => i.startsWith('signing')).sort()).toEqual(['signing-heal-failed', 'signing-request-disagrees']);
    });
});
