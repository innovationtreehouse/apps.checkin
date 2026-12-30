/**
 * @jest-environment node
 */
/**
 * The database guards on payment rows, plan requests and row owners: each bad write is
 * refused under the guard's own name, and the write next to it that the guard allows goes in.
 */
import type { Prisma } from '@/generated/prisma/client';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { uniqueViolationFields } from '@/lib/prismaUniqueViolation';
import { deleteMembershipsWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';
import { TEST_MEMBERSHIP_YEAR } from '@/test-helpers/membershipYear';

const TAG = 'application-guards-test';
const T = new Date('2026-11-01T12:00:00Z');

let seq = 0;
const householdIds: number[] = [];
const personIds: number[] = [];

type Family = { householdId: number; orgMembershipId: number; personId: number };

async function family(): Promise<Family> {
    const household = await prisma.household.create({ data: { name: `Family ${seq++} ${TAG}` } });
    householdIds.push(household.id);
    const person = await fixtureClient.person.create({ data: { name: `Adult ${seq} ${TAG}`, email: `adult-${seq++}-${TAG}@example.com`, isHouseholdLead: true, householdId: household.id } });
    personIds.push(person.id);
    const membership = await fixtureClient.orgMembership.create({ data: { memberSince: new Date('2026-01-01'), householdId: household.id, status: 'NONE' } });
    return { householdId: household.id, orgMembershipId: membership.id, personId: person.id };
}

/** A paid joining application, held for its check. */
async function application(f: Family): Promise<number> {
    const p = await fixtureClient.orgMembershipProcess.create({
        data: {
            kind: 'INITIAL', status: 'PENDING_BG_CLEARANCE', orgMembershipId: f.orgMembershipId, membershipYear: TEST_MEMBERSHIP_YEAR,
            submittedAt: T, contractSignedAt: T, paidAt: T, appliesToYear: TEST_MEMBERSHIP_YEAR,
        },
    });
    return p.id;
}

function payment(processId: number, over: Partial<Prisma.MembershipPaymentUncheckedCreateInput> = {}) {
    return fixtureClient.membershipPayment.create({
        data: { processId, kind: 'STORE_ORDER', shopifyOrderId: `order-${seq++}-${TAG}`, membershipYear: TEST_MEMBERSHIP_YEAR, recordedAt: T, paying: true, ...over },
    });
}

function openRequest(processId: number) {
    return fixtureClient.paymentPlanRequest.create({ data: { processId, kind: 'PAYMENT_PLAN', year: TEST_MEMBERSHIP_YEAR, requestedAt: T } });
}

/** The error `write` is refused with; fails the test when the write goes in. */
async function refusal(write: () => Promise<unknown>): Promise<unknown> {
    try {
        await write();
    } catch (e) {
        return e;
    }
    throw new Error('The database accepted a write its guard should refuse.');
}

/** Whether `error` is a unique violation of `index`, on `fields`. */
function violates(error: unknown, index: string, fields: string[]): boolean {
    return JSON.stringify(error).includes(index) && JSON.stringify(uniqueViolationFields(error)) === JSON.stringify(fields);
}

afterEach(async () => {
    await fixtureClient.signingRequest.deleteMany({ where: { subjectPersonId: { in: personIds } } });
    await deleteProcessesWithDependents(fixtureClient, { where: { subjectPersonId: { in: personIds } } });
    await deleteProcessesWithDependents(fixtureClient, { where: { requestedForHouseholdId: { in: householdIds } } });
    await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: householdIds } });
    await fixtureClient.person.deleteMany({ where: { id: { in: personIds } } });
    await prisma.household.deleteMany({ where: { id: { in: householdIds } } });
    householdIds.length = 0;
    personIds.length = 0;
});

describe('one payment row per store order', () => {
    it('refuses a second row for an order another application holds, under its order', async () => {
        const first = await application(await family());
        const second = await application(await family());
        const { shopifyOrderId } = await payment(first, { refundSource: 'STORE', refundedAt: T });
        const error = await refusal(() => payment(second, { shopifyOrderId, paying: false }));
        expect(violates(error, 'MembershipPayment_shopifyOrderId_key', ['shopifyOrderId'])).toBe(true);
    });

    it('takes any number of rows with no order', async () => {
        const id = await application(await family());
        await payment(id, { kind: 'BOARD_GRANT', shopifyOrderId: null, refundSource: 'BOARD', refundedAt: T });
        await payment(id, { kind: 'PLAN_CERTIFIED', shopifyOrderId: null });
        expect(await prisma.membershipPayment.count({ where: { processId: id } })).toBe(2);
    });
});

describe('one unrefunded paying row per application', () => {
    it('refuses a second unrefunded paying row, under its application', async () => {
        const id = await application(await family());
        await payment(id);
        const error = await refusal(() => payment(id));
        expect(violates(error, 'MembershipPayment_one_unrefunded_paying', ['processId'])).toBe(true);
    });

    it('takes a refunded paying row and a duplicate beside the paying row', async () => {
        const id = await application(await family());
        await payment(id, { refundSource: 'STORE', refundedAt: T });
        await payment(id);
        await payment(id, { paying: false });
        expect(await prisma.membershipPayment.count({ where: { processId: id } })).toBe(3);
    });
});

describe('one open payment-plan request per application', () => {
    it('refuses a second open request, under its application', async () => {
        const id = await application(await family());
        await openRequest(id);
        const error = await refusal(() => openRequest(id));
        expect(violates(error, 'PaymentPlanRequest_one_open', ['processId'])).toBe(true);
    });

    it('takes an open request beside a closed one', async () => {
        const id = await application(await family());
        await fixtureClient.paymentPlanRequest.create({ data: { processId: id, kind: 'SCHOLARSHIP', year: TEST_MEMBERSHIP_YEAR, requestedAt: T, outcome: 'REFUSED', decidedAt: T } });
        await openRequest(id);
        expect(await prisma.paymentPlanRequest.count({ where: { processId: id } })).toBe(2);
    });
});

describe('the owner of each application row', () => {
    const refusedBy = async (constraint: string, data: Prisma.OrgMembershipProcessUncheckedCreateInput) =>
        String(await refusal(() => fixtureClient.orgMembershipProcess.create({ data }))).includes(constraint);

    it('refuses a household application with no household, or that also names a person', async () => {
        const f = await family();
        const base: Prisma.OrgMembershipProcessUncheckedCreateInput = { kind: 'INITIAL', status: 'INTAKE', membershipYear: TEST_MEMBERSHIP_YEAR };
        expect(await refusedBy('process_household_owner', base)).toBe(true);
        expect(await refusedBy('process_household_owner', { ...base, orgMembershipId: f.orgMembershipId, subjectPersonId: f.personId })).toBe(true);
        expect(await refusedBy('process_household_owner', { ...base, kind: 'MEMBERSHIP_RESIGN', status: 'PENDING_EXTERNAL_ACTION' })).toBe(true);
    });

    it('refuses a check review that names neither its person nor a household', async () => {
        expect(await refusedBy('process_check_review_owner', { kind: 'PERSON_BG', status: 'PENDING_BG_REVIEW' })).toBe(true);
    });

    it('refuses a person\'s agreement that names nobody', async () => {
        expect(await refusedBy('process_person_owner', { kind: 'PERSON_AGREEMENT', status: 'PENDING_EXTERNAL_ACTION', membershipYear: TEST_MEMBERSHIP_YEAR })).toBe(true);
        expect(await refusedBy('process_person_owner', { kind: 'KEY_VOLUNTEER_AGREEMENT', status: 'PENDING_EXTERNAL_ACTION' })).toBe(true);
    });

    it('takes each kind with its owner', async () => {
        const f = await family();
        await fixtureClient.orgMembershipProcess.createMany({
            data: [
                { kind: 'INITIAL', status: 'INTAKE', orgMembershipId: f.orgMembershipId, membershipYear: TEST_MEMBERSHIP_YEAR },
                { kind: 'PERSON_BG', status: 'PENDING_BG_REVIEW', requestedForHouseholdId: f.householdId },
                { kind: 'PERSON_BG', status: 'PENDING_BG_REVIEW', subjectPersonId: f.personId },
                { kind: 'PERSON_AGREEMENT', status: 'PENDING_EXTERNAL_ACTION', subjectPersonId: f.personId, membershipYear: TEST_MEMBERSHIP_YEAR },
                { kind: 'KEY_VOLUNTEER_AGREEMENT', status: 'PENDING_EXTERNAL_ACTION', subjectPersonId: f.personId, orgMembershipId: f.orgMembershipId },
            ],
        });
        expect(await prisma.orgMembershipProcess.count({ where: { OR: [{ orgMembershipId: f.orgMembershipId }, { subjectPersonId: f.personId }, { requestedForHouseholdId: f.householdId }] } })).toBe(5);
    });
});

describe('the owner of each signing request', () => {
    const refused = async (data: Prisma.SigningRequestUncheckedCreateInput) =>
        String(await refusal(() => fixtureClient.signingRequest.create({ data }))).includes('signing_request_one_owner');

    it('refuses a request that names nobody, or both a household and a person', async () => {
        const f = await family();
        expect(await refused({ document: 'MEMBERSHIP' })).toBe(true);
        expect(await refused({ document: 'MEMBERSHIP', orgMembershipId: f.orgMembershipId, subjectPersonId: f.personId })).toBe(true);
    });

    it('takes a household\'s request and a person\'s', async () => {
        const f = await family();
        await fixtureClient.signingRequest.create({ data: { document: 'MEMBERSHIP', orgMembershipId: f.orgMembershipId } });
        await fixtureClient.signingRequest.create({ data: { document: 'KEY_VOLUNTEER', subjectPersonId: f.personId } });
        expect(await prisma.signingRequest.count({ where: { OR: [{ orgMembershipId: f.orgMembershipId }, { subjectPersonId: f.personId }] } })).toBe(2);
    });
});
