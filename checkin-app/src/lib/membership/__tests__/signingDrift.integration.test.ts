/**
 * @jest-environment node
 */
/**
 * The signing-request drift report over a real database: each class seeded as a row
 * and its request, the report run, and the class found once on that row.
 */
import type { Prisma } from '@/generated/prisma/client';
import prisma from '@/lib/prisma';
import { fixtureClient, type FixtureTx } from '@/lib/dev/fixtureClient';
import { deleteMembershipsWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';
import { scanSigningDrift } from '@/lib/membership/signingDrift';
import { TEST_MEMBERSHIP_YEAR } from '@/test-helpers/membershipYear';
import { withoutGuards } from '@/test-helpers/withoutGuards';

const TAG = 'signing-drift-test';
const T = new Date('2026-11-01T12:00:00Z');
const RESIGN_VERSION = 9_001;

let seq = 0;
const householdIds: number[] = [];
const processIds: number[] = [];
const requestIds: number[] = [];

type Family = { householdId: number; orgMembershipId: number; leadId: number; adultId: number };

/** A household with a lead, another adult and a membership row. */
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

/** An adult's agreement, claimed by that adult, and its request as the copier writes it, each changed by the overrides. */
async function agreement(
    f: Family,
    row: Partial<Prisma.OrgMembershipProcessUncheckedCreateInput> = {},
    request: Partial<Prisma.SigningRequestUncheckedCreateInput> = {},
    db: FixtureTx = fixtureClient,
): Promise<number> {
    const p = await db.orgMembershipProcess.create({
        data: {
            kind: 'PERSON_AGREEMENT', status: 'PENDING_EXTERNAL_ACTION', subjectPersonId: f.adultId, orgMembershipId: f.orgMembershipId,
            membershipYear: TEST_MEMBERSHIP_YEAR, zohoSignerPersonId: f.adultId, zohoClaimedAt: T, ...row,
        },
    });
    processIds.push(p.id);
    await db.signingRequest.create({
        data: { id: p.id, document: 'MEMBERSHIP', subjectPersonId: p.subjectPersonId, claimedById: p.zohoSignerPersonId, zohoClaimedAt: p.zohoClaimedAt, ...request },
    });
    requestIds.push(p.id);
    return p.id;
}

/** A closed joining application whose own request is still open and unsigned. */
async function closedApplicationKeepingRequest(f: Family): Promise<number> {
    const request = await fixtureClient.signingRequest.create({ data: { document: 'MEMBERSHIP', orgMembershipId: f.orgMembershipId } });
    requestIds.push(request.id);
    const p = await fixtureClient.orgMembershipProcess.create({
        data: {
            kind: 'INITIAL', status: 'ARCHIVED', archivedFromStatus: 'PENDING_EXTERNAL_ACTION', archivedAt: T, archivedReason: 'BOARD',
            orgMembershipId: f.orgMembershipId, membershipYear: TEST_MEMBERSHIP_YEAR, submittedAt: T, signingRequestId: request.id,
        },
    });
    processIds.push(p.id);
    return p.id;
}

/** The classes the report finds on one row. */
async function classesOf(processId: number, db: FixtureTx | typeof prisma = prisma): Promise<string[]> {
    return (await scanSigningDrift(db)).filter((f) => f.processId === processId).map((f) => f.cls);
}

afterEach(async () => {
    await deleteProcessesWithDependents(fixtureClient, { where: { id: { in: processIds } } });
    await fixtureClient.signingRequest.deleteMany({ where: { id: { in: requestIds } } });
    await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: householdIds } });
    await prisma.auditLog.deleteMany({ where: { actorSystem: `system:${TAG}` } });
    await fixtureClient.agreementDocumentVersion.deleteMany({ where: { document: 'MEMBERSHIP', version: RESIGN_VERSION } });
    await fixtureClient.person.deleteMany({ where: { householdId: { in: householdIds } } });
    await prisma.household.deleteMany({ where: { id: { in: householdIds } } });
    householdIds.length = 0;
    processIds.length = 0;
    requestIds.length = 0;
});

describe('signing-request drift report', () => {
    it('finds nothing on an agreement whose request matches it', async () => {
        const id = await agreement(await family());
        expect(await classesOf(id)).toEqual([]);
    });

    it('signing-request-disagrees: a claimer cleared by a person merge', async () => {
        const id = await agreement(await family(), {}, { claimedById: null });
        expect(await classesOf(id)).toEqual(['signing-request-disagrees']);
    });

    it('signing-request-ownerless: a person\'s agreement copied with nobody to sign it', async () => {
        const f = await family();
        await withoutGuards(fixtureClient, ['process_person_owner', 'signing_request_one_owner'], async (tx) => {
            const id = await agreement(f, { subjectPersonId: null }, {}, tx);
            expect(await classesOf(id, tx)).toEqual(['signing-request-ownerless']);
        });
    });

    it('signing-close-defaulted-board: a closed agreement filed as the Board\'s with no close audit row', async () => {
        const id = await agreement(await family(), { status: 'ARCHIVED', archivedAt: T }, { archivedAt: T, archivedReason: 'BOARD' });
        expect(await classesOf(id)).toEqual(['signing-close-defaulted-board']);
    });

    it('accepts a Board close its audit row records', async () => {
        const id = await agreement(await family(), { status: 'ARCHIVED', archivedAt: T }, { archivedAt: T, archivedReason: 'BOARD' });
        await prisma.auditLog.create({
            data: { actorId: 0, actorSystem: `system:${TAG}`, action: 'EDIT', tableName: 'OrgMembershipProcess', affectedEntityId: id, newData: { status: 'ARCHIVED' }, timestamp: T },
        });
        expect(await classesOf(id)).toEqual([]);
    });

    it('known-request-held-for-resign: a closed application\'s request held while the household owes a re-sign', async () => {
        const f = await family('ACTIVE');
        await fixtureClient.agreementDocumentVersion.create({
            data: {
                document: 'MEMBERSHIP', version: RESIGN_VERSION, s3Key: `${TAG}.pdf`, sha256: TAG, byteSize: 1, pageCount: 1,
                minimumVersion: RESIGN_VERSION, resignTiming: 'NOW', adoptedById: f.leadId,
            },
        });
        const id = await closedApplicationKeepingRequest(f);
        expect(await classesOf(id)).toEqual(['known-request-held-for-resign']);
    });

    it('counts the same open request as drift when the household owes no re-sign', async () => {
        const id = await closedApplicationKeepingRequest(await family('ACTIVE'));
        expect(await classesOf(id)).toEqual(['signing-request-disagrees']);
    });

    it('info-settle-in-flight: a row changed in the last few minutes is left for the next run', async () => {
        const id = await agreement(await family(), {}, { claimedById: null });
        await prisma.auditLog.create({ data: { actorId: 0, actorSystem: `system:${TAG}`, action: 'EDIT', tableName: 'OrgMembershipProcess', affectedEntityId: id } });
        expect(await classesOf(id)).toEqual(['info-settle-in-flight']);
    });

    it('writes nothing to the request it reads', async () => {
        const id = await agreement(await family(), {}, { claimedById: null });
        const before = await prisma.signingRequest.findUniqueOrThrow({ where: { id } });
        await scanSigningDrift(prisma);
        expect(await prisma.signingRequest.findUniqueOrThrow({ where: { id } })).toEqual(before);
    });
});
