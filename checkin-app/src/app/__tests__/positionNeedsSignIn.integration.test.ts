/**
 * @jest-environment node
 */
/**
 * A position of trust is newly given only to someone who has signed in and has no open
 * household question, on every path that gives one. Someone who already holds a position
 * keeps it, and a merge is judged on the record it leaves.
 */
import { POST as createProgram } from '@/app/api/programs/route';
import { POST as certify } from '@/app/api/shop/certifications/route';
import { POST as mergePeople } from '@/app/api/membership-ops/people/merge/route';
import { GET as analyzeMerge } from '@/app/api/membership-ops/people/merge/analyze/route';
import { listApproverOptions, setBucketOwner, setBucketTreasurer } from '@/lib/finance/budgetOwners';
import { ANSWER_HOUSEHOLD_FIRST, SIGN_IN_FIRST } from '@/lib/person/positionEligibility';
import { startNextRun } from '@/lib/programs/nextRun';
import { updateProgram } from '@/lib/programs/update';
import { setRoleFlag } from '@/lib/roles';
import { toolNameFields } from '@/lib/shop/toolName';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { setBgRecheckPolicy, setMembershipYearBoundary } from '@/test-helpers/boardSettings';
import { deleteMembershipsWithDependents, deletePeopleWithDependents } from '@/test-helpers/membershipCleanup';
import { fixtureProgramName } from '@/test-helpers/programName';
import { signedIn } from '@/test-helpers/signedIn';
import prisma from '@/lib/prisma';
import type { NextRequest } from 'next/server';
import { getServerSession } from 'next-auth/next';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/email', () => ({ ...jest.requireActual('@/lib/email'), sendEmail: jest.fn().mockResolvedValue(true) }));
// Leader eligibility and the agreement a new leader owes have their own tests.
jest.mock('@/lib/programs/leaderEligibility', () => ({ ...jest.requireActual('@/lib/programs/leaderEligibility'), programLeaderIneligibility: jest.fn().mockResolvedValue(null) }));
jest.mock('@/lib/membership/personAgreementTriggers', () => ({
    ...jest.requireActual('@/lib/membership/personAgreementTriggers'),
    openPersonAgreementOnEngage: jest.fn().mockResolvedValue(null),
}));

const TAG = 'position-sign-in-test';
const DATES = { appliesToYear: 2099, startAt: new Date('2099-01-01'), endAt: new Date('2099-03-31') };
type Standing = 'never signed in' | 'open question' | 'signed in';

let restores: (() => Promise<void>)[] = [];
let boardId: number;
let settledId: number;
let seq = 0;

async function person(standing: Standing, { member = false } = {}): Promise<number> {
    seq += 1;
    const { id } = await fixtureClient.person.create({
        data: {
            ...(standing !== 'never signed in' && signedIn()),
            householdJoinPending: standing === 'open question',
            email: `p${seq}-${TAG}@example.com`, name: `${TAG} ${seq}`, dateOfBirth: new Date('1985-04-01'), lastBackgroundCheck: new Date(), isHouseholdLead: true,
            household: { create: { name: `${TAG} HH ${seq}`, ...(member && { orgMembership: { create: { memberSince: new Date('2026-01-01'), status: 'ACTIVE' } } }) } },
        },
    });
    return id;
}

const program = (leadMentorId: number) => prisma.program.create({ data: { ...fixtureProgramName(`${TAG} program ${++seq}`), ...DATES, phase: 'FINISHED', leadMentorId } });
const bucket = (ownerId: number | null = null) => prisma.budgetOwner.create({ data: { name: `${TAG} bucket ${++seq}`, ownerId } });
const tool = () => prisma.tool.create({ data: toolNameFields(`${TAG} tool ${++seq}`) });
const holdRole = (personId: number) => prisma.personRole.create({ data: { personId, role: 'KEYHOLDER' } });

const board = () => ({ id: boardId, isBoardMember: true, isSysadmin: false });
const post = (path: string, body: unknown) => new Request(`http://localhost${path}`, { method: 'POST', body: JSON.stringify(body) }) as unknown as NextRequest;
/** The refusal a call threw, or null when it went through. */
const thrown = (call: Promise<unknown>) => call.then(() => null, (e: Error) => e.message);
const errorOf = async (res: Response): Promise<string | null> => res.ok ? null : (await res.json()).error;
const edit = async (programId: number, patch: Parameters<typeof updateProgram>[1]) => {
    const result = await updateProgram(await prisma.program.findUniqueOrThrow({ where: { id: programId } }), patch, board());
    return result.ok ? null : result.message;
};
const setLevel = async (personId: number, toolId: number, level: string) =>
    errorOf(await certify(post('/api/shop/certifications', { personId, toolId, level, acknowledgeLastCertifier: true })));

async function wipe() {
    const people = { email: { contains: TAG } };
    const ids = (await prisma.person.findMany({ where: people, select: { id: true } })).map((p) => p.id);
    const named = { name: { contains: TAG } };
    await prisma.emailOutbox.deleteMany({ where: { OR: [{ recipient: { contains: TAG } }, { recipientPersonId: { in: ids } }] } });
    await prisma.auditLog.deleteMany({ where: { OR: [{ actorId: { in: ids } }, { tableName: 'PersonRole', affectedEntityId: { in: ids } }] } });
    await prisma.budgetOwnerTreasurer.deleteMany({ where: { budgetOwner: named } });
    await prisma.budgetOwner.deleteMany({ where: named });
    await prisma.program.updateMany({ where: named, data: { previousRunId: null } });
    await prisma.program.deleteMany({ where: named });
    await prisma.toolStatus.deleteMany({ where: { tool: named } });
    await prisma.tool.deleteMany({ where: named });
    await prisma.personMerge.deleteMany({ where: { OR: [{ toId: { in: ids } }, { fromId: { in: ids } }] } });
    await prisma.personRole.deleteMany({ where: { personId: { in: ids } } });
    await deletePeopleWithDependents(fixtureClient, people);
    await deleteMembershipsWithDependents(fixtureClient, { household: named });
    await prisma.household.deleteMany({ where: named });
}

beforeAll(async () => {
    restores = [await setMembershipYearBoundary(), await setBgRecheckPolicy()];
    await wipe();
    boardId = await person('signed in');
    settledId = await person('signed in');
});

beforeEach(() => {
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });
});

afterAll(async () => {
    await wipe();
    for (const restore of restores.reverse()) await restore();
});

/** Each path that gives a position, answering its refusal message or null. */
const GIVES: [string, (personId: number) => Promise<string | null>][] = [
    ['a role, by the Board', (id) => thrown(setRoleFlag(prisma, id, 'isKeyholder', true, board()))],
    ['the first sysadmin, by the bootstrap', (id) => thrown(setRoleFlag(prisma, id, 'isSysadmin', true, { system: 'system:bootstrap-sysadmin' }))],
    ['leader of a new program', async (id) => errorOf(await createProgram(post('/api/programs', {
        name: `${TAG} new ${++seq}`, leadMentorId: id, startAt: '2099-01-01', endAt: '2099-03-31', maxParticipants: 5, free: true, appliesToYear: 2099,
    })))],
    ['leader of an existing program', async (id) => edit((await program(settledId)).id, { leadMentorId: id })],
    ['leader of the next run', async (id) => thrown(startNextRun((await program(id)).id, { name: `${TAG} next ${++seq}`, startAt: '2099-04-01', endAt: '2099-06-30', free: true }, { id: boardId, isBoardMember: true }))],
    ['bucket owner', async (id) => thrown(setBucketOwner(boardId, (await bucket()).id, id))],
    ['bucket treasurer', async (id) => thrown(setBucketTreasurer(boardId, (await bucket()).id, id, true))],
    ['tool certifier', async (id) => setLevel(id, (await tool()).id, 'MAY_CERTIFY_OTHERS')],
];

describe.each(GIVES)('giving %s', (_label, give) => {
    it.each<[Standing, string | null]>([
        ['never signed in', SIGN_IN_FIRST],
        ['open question', ANSWER_HOUSEHOLD_FIRST],
        ['signed in', null],
    ])('to someone with standing "%s" answers %s', async (standing, refusal) => {
        const id = await person(standing, { member: true });
        expect(await give(id)).toBe(refusal);
    });
});

it('a refused leader leaves no next run, and a refused certifier no certification', async () => {
    const id = await person('never signed in', { member: true });
    const previous = await program(id);
    await thrown(startNextRun(previous.id, { name: `${TAG} next ${++seq}`, startAt: '2099-04-01', endAt: '2099-06-30', free: true }, { id: boardId, isBoardMember: true }));
    expect(await prisma.program.count({ where: { previousRunId: previous.id } })).toBe(0);
    const { id: toolId } = await tool();
    await setLevel(id, toolId, 'MAY_CERTIFY_OTHERS');
    expect(await prisma.toolStatus.count({ where: { personId: id } })).toBe(0);
});

describe('someone who already holds a position and never signed in', () => {
    it('keeps a role when it is saved again, and can lose it', async () => {
        const id = await person('never signed in');
        await holdRole(id);
        expect(await setRoleFlag(prisma, id, 'isKeyholder', true, board())).toMatchObject({ changed: false });
        expect(await setRoleFlag(prisma, id, 'isKeyholder', false, board())).toMatchObject({ changed: true, after: false });
    });

    it('keeps a program when its form resends them, and can be replaced', async () => {
        const { id: programId } = await program(await person('never signed in'));
        const { leadMentorId } = await prisma.program.findUniqueOrThrow({ where: { id: programId } });
        expect(await edit(programId, { leadMentorId, name: `${TAG} renamed ${++seq}` })).toBeNull();
        expect(await edit(programId, { leadMentorId: settledId })).toBeNull();
    });

    it('keeps a bucket when it is saved again, and can be removed', async () => {
        const id = await person('never signed in');
        const { id: bucketId } = await bucket(id);
        await prisma.budgetOwnerTreasurer.create({ data: { budgetOwnerId: bucketId, personId: id } });
        expect(await thrown(setBucketOwner(boardId, bucketId, id))).toBeNull();
        expect(await thrown(setBucketTreasurer(boardId, bucketId, id, true))).toBeNull();
        expect(await thrown(setBucketTreasurer(boardId, bucketId, id, false))).toBeNull();
        expect(await thrown(setBucketOwner(boardId, bucketId, null))).toBeNull();
    });

    it('keeps a certifier level when it is saved again', async () => {
        const id = await person('never signed in', { member: true });
        const { id: toolId } = await tool();
        await prisma.toolStatus.create({ data: { personId: id, toolId, level: 'MAY_CERTIFY_OTHERS' } });
        expect(await setLevel(id, toolId, 'MAY_CERTIFY_OTHERS')).toBeNull();
        expect(await setLevel(id, toolId, 'CERTIFIED')).toBeNull();
    });
});

it('the approver picker offers only people who can be named', async () => {
    const [never, open, ready] = [await person('never signed in'), await person('open question'), await person('signed in')];
    const offered = (await listApproverOptions(boardId)).map((p) => p.id);
    expect(offered).toContain(ready);
    expect(offered).not.toContain(never);
    expect(offered).not.toContain(open);
    expect(offered).not.toContain(boardId);
});

describe('a merge', () => {
    const merge = async (keepId: number, mergeId: number) => errorOf(await mergePeople(post('/api/membership-ops/people/merge', {
        keepId, mergeId, fieldChoices: { name: 'keep', identity: 'keep' }, emailChangeReason: 'Same person',
    })));
    const preview = async (keepId: number, mergeId: number): Promise<string | null> => {
        const res = await analyzeMerge(new Request(`http://localhost/api/membership-ops/people/merge/analyze?a=${keepId}&b=${mergeId}`) as unknown as NextRequest);
        return (await res.json()).membershipBlock.aAsKeeper;
    };

    it.each<[string, Standing, Standing, 'keeper' | 'merged-away' | null, string | null]>([
        ['refuses moving a position onto a record when neither side signs in', 'never signed in', 'never signed in', 'merged-away', SIGN_IN_FIRST],
        ['refuses a keeper who holds one when neither side signs in', 'never signed in', 'never signed in', 'keeper', SIGN_IN_FIRST],
        ['refuses a keeper with an open question', 'open question', 'signed in', 'merged-away', ANSWER_HOUSEHOLD_FIRST],
        ['allows it when the sign-in comes across with the merge', 'never signed in', 'signed in', 'keeper', null],
        ["drops the merged-away record's open question", 'signed in', 'open question', 'merged-away', null],
        ['is not refused when nobody holds a position', 'never signed in', 'never signed in', null, null],
    ])('%s, in the preview and on the merge', async (_label, keeper, mergedAway, holder, refusal) => {
        const [keepId, mergeId] = [await person(keeper), await person(mergedAway)];
        if (holder) await holdRole(holder === 'keeper' ? keepId : mergeId);
        const expected = refusal === null ? null : expect.stringContaining(refusal);
        expect(await preview(keepId, mergeId)).toEqual(expected);
        expect(await merge(keepId, mergeId)).toEqual(expected);
        expect(await prisma.person.count({ where: { id: mergeId } })).toBe(refusal === null ? 0 : 1);
    });
});
