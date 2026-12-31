/**
 * @jest-environment node
 */
/**
 * PUT /api/membership-ops/people/[id] with `ageToCome`: the Board records an adult or child
 * age group for someone on file whose age is still owed.
 */
import { PUT } from '@/app/api/membership-ops/people/[id]/route';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import type { AgeToCome } from '@/generated/prisma/client';
import { AGE_GROUP_BOARD_ONLY_REFUSAL, AGE_GROUP_CHOICE_REFUSAL, AGE_ON_FILE_REFUSAL, CHILD_LEADS_HOUSEHOLD_REFUSAL } from '@/lib/person/adultDob';
import { auditJson, expectAuditRow } from '@/test-helpers/expectAuditRow';
import { getServerSession } from 'next-auth/next';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));

const TAG = 'person-age-group-test';
let actorId: number;
let householdId: number;
let seq = 0;

type Fixture = { dateOfBirth?: Date; isDeclaredAdult?: boolean; ageToCome?: AgeToCome; isHouseholdLead?: boolean; householdJoinPending?: boolean };
const addPerson = (data: Fixture = {}) => {
    seq += 1;
    return fixtureClient.person.create({ data: { email: `p${seq}-${TAG}@example.com`, name: `Person ${seq}`, householdId, ...data } });
};

const signedInAs = (roles: { isBoardMember?: boolean; isSysadmin?: boolean }) =>
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: actorId, ...roles } });

const save = (id: number, body: object) => PUT(
    new Request(`http://localhost/api/membership-ops/people/${id}`, { method: 'PUT', body: JSON.stringify(body) }) as unknown as Parameters<typeof PUT>[0],
    { params: Promise.resolve({ id: String(id) }) },
);

const stored = (id: number) => prisma.person.findUniqueOrThrow({ where: { id } });

beforeAll(async () => {
    householdId = (await fixtureClient.household.create({ data: { name: `${TAG} household` } })).id;
    actorId = (await addPerson({ isDeclaredAdult: true, isHouseholdLead: true })).id;
});

beforeEach(() => signedInAs({ isBoardMember: true }));

afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { actorId } });
    await prisma.person.deleteMany({ where: { householdId } });
    await prisma.household.delete({ where: { id: householdId } });
});

describe('recording an age group', () => {
    it.each(['ADULT', 'CHILD'] as const)('records %s for the Board, and leaves it out of the answer', async (group) => {
        const person = await addPerson();
        const res = await save(person.id, { ageToCome: group });
        expect(res.status).toBe(200);
        expect((await res.json()).participant).not.toHaveProperty('ageToCome');
        expect(await stored(person.id)).toMatchObject({ ageToCome: group, isDeclaredAdult: false, dateOfBirth: null });
    });

    it('corrects a wrong group while the age is still owed', async () => {
        const person = await addPerson({ ageToCome: 'CHILD' });
        expect((await save(person.id, { ageToCome: 'ADULT' })).status).toBe(200);
        expect((await stored(person.id)).ageToCome).toBe('ADULT');
    });

    it('leaves the group alone on a save that does not send it', async () => {
        const person = await addPerson({ ageToCome: 'CHILD' });
        expect((await save(person.id, { name: 'Renamed', isDeclaredAdult: false })).status).toBe(200);
        expect(await stored(person.id)).toMatchObject({ name: 'Renamed', ageToCome: 'CHILD' });
    });

    it('lets an over-25 declaration in the same save win', async () => {
        const person = await addPerson({ ageToCome: 'CHILD' });
        expect((await save(person.id, { isDeclaredAdult: true, ageToCome: 'ADULT' })).status).toBe(200);
        expect(await stored(person.id)).toMatchObject({ isDeclaredAdult: true, ageToCome: null });
    });

    it('allows a household lead to be recorded as an adult', async () => {
        const lead = await addPerson({ isHouseholdLead: true });
        expect((await save(lead.id, { ageToCome: 'ADULT' })).status).toBe(200);
        expect((await stored(lead.id)).ageToCome).toBe('ADULT');
    });
});

describe('refusals write nothing', () => {
    it('a sysadmin off the Board', async () => {
        const person = await addPerson();
        signedInAs({ isSysadmin: true });
        const res = await save(person.id, { name: 'Renamed', ageToCome: 'ADULT' });
        expect(res.status).toBe(403);
        expect((await res.json()).error).toBe(AGE_GROUP_BOARD_ONLY_REFUSAL);
        expect(await stored(person.id)).toMatchObject({ name: person.name, ageToCome: null });
    });

    it.each(['TEEN', '', null, true])('an unknown value: %p', async (value) => {
        const person = await addPerson({ ageToCome: 'ADULT' });
        const res = await save(person.id, { ageToCome: value });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe(AGE_GROUP_CHOICE_REFUSAL);
        expect((await stored(person.id)).ageToCome).toBe('ADULT');
    });

    it.each([
        ['a birth date', { dateOfBirth: new Date('2015-01-01') }],
        ['the over-25 mark', { isDeclaredAdult: true }],
    ])('someone who has %s', async (_what, age) => {
        const person = await addPerson(age);
        const res = await save(person.id, { name: 'Renamed', ageToCome: 'ADULT' });
        expect(res.status).toBe(409);
        expect((await res.json()).error).toBe(AGE_ON_FILE_REFUSAL);
        expect(await stored(person.id)).toMatchObject({ name: person.name, ageToCome: null });
    });

    it('a child who leads a household', async () => {
        const lead = await addPerson({ isHouseholdLead: true });
        const res = await save(lead.id, { ageToCome: 'CHILD' });
        expect(res.status).toBe(409);
        expect((await res.json()).error).toBe(CHILD_LEADS_HOUSEHOLD_REFUSAL);
        expect((await stored(lead.id)).ageToCome).toBeNull();
    });
});

it.each([
    ['ADULT', null],
    ['CHILD', null],
    ['ADULT', 'CHILD'],
    ['CHILD', 'ADULT'],
] as const)('audits who recorded %s, and that %s was recorded before', async (group, before) => {
    const person = await addPerson({ householdJoinPending: true, ...(before && { ageToCome: before }) });
    expect((await save(person.id, { ageToCome: group })).status).toBe(200);
    const audit = await expectAuditRow(prisma, { action: 'EDIT', tableName: 'Person', affectedEntityId: person.id });
    expect(audit.actorId).toBe(actorId);
    expect(auditJson(audit.oldData)).toEqual({ name: person.name, nickname: null, email: person.email, phone: null, isDeclaredAdult: false, ageToCome: before });
    expect(auditJson(audit.newData)).toEqual({ ageToCome: group });
});

it('leaves the age group out of the audit row on a save that does not send one', async () => {
    const person = await addPerson({ ageToCome: 'CHILD' });
    expect((await save(person.id, { name: 'Renamed' })).status).toBe(200);
    const audit = await expectAuditRow(prisma, { action: 'EDIT', tableName: 'Person', affectedEntityId: person.id });
    expect(auditJson(audit.oldData)).not.toHaveProperty('ageToCome');
    expect(auditJson(audit.newData)).toEqual({ name: 'Renamed' });
});

it('leaves the household question out of the audit row on a later save for a recorded youth', async () => {
    const person = await addPerson({ ageToCome: 'CHILD', householdJoinPending: true });
    expect((await save(person.id, { name: 'Renamed' })).status).toBe(200);
    expect((await stored(person.id)).householdJoinPending).toBe(false);
    const audit = await expectAuditRow(prisma, { action: 'EDIT', tableName: 'Person', affectedEntityId: person.id });
    expect(auditJson(audit.newData)).not.toHaveProperty('householdJoinPending');
});
