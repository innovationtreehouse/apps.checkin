/**
 * @jest-environment node
 */
/**
 * A household keeps at least one lead with an email, against real Postgres: every
 * write path that clears an email or drops a lead refuses when it would leave a
 * household that has such a lead with none. A household with none already is left
 * alone. "Start next run" refuses to copy a leader with no email.
 */
import { DELETE as demoteLead } from '@/app/api/household/lead/route';
import { PATCH as memberEdit } from '@/app/api/household/member/route';
import { PUT as boardEdit } from '@/app/api/membership-ops/people/[id]/route';
import { POST as boardMove } from '@/app/api/membership-ops/people/[id]/household/route';
import { POST as answerQuestion } from '@/app/api/profile/household-question/route';
import { prepareMerge } from '@/lib/person/merge/execute';
import { startNextRun } from '@/lib/programs/nextRun';
import { GRANT_NEEDS_LEAD_EMAIL, LEAD_WITH_EMAIL_REQUIRED } from '@/lib/household/leads';
import { LEADER_NEEDS_EMAIL } from '@/lib/programs/leaderEligibility';
import type { AuthenticatedUser } from '@/types/auth';
import type { NextRequest } from 'next/server';
import prisma from '@/lib/prisma';
import { getServerSession } from 'next-auth/next';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { deleteMembershipsWithDependents } from '@/test-helpers/membershipCleanup';
import { fixtureProgramName } from '@/test-helpers/programName';
import { householdWithLead } from '@/test-helpers/householdLead';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));

const TAG = 'lead-with-email-test';
let seq = 0;
const householdIds: number[] = [];
const programIds: number[] = [];

const signedInAs = (id: number, extra: object = {}) =>
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id, ...extra } });
const asBoard = () => signedInAs(boardId, { isSysadmin: false, isBoardMember: true });

const json = (url: string, method: string, body: unknown) =>
    new Request(url, { method, body: JSON.stringify(body) }) as unknown as NextRequest;
const idParams = (id: number) => ({ params: Promise.resolve({ id: String(id) }) });

async function household() {
    const h = await prisma.household.create({ data: { name: `${TAG} household ${++seq}` } });
    householdIds.push(h.id);
    return h.id;
}

/** A household with its own lead, who has no email, for a person who must not be one. */
async function ledHousehold() {
    const id = await householdWithLead(fixtureClient, { name: `${TAG} household ${++seq}` });
    householdIds.push(id);
    return id;
}

async function person(householdId: number, data: { email?: string | null; googleId?: string; isHouseholdLead?: boolean; householdJoinPending?: boolean } = {}) {
    seq += 1;
    return fixtureClient.person.create({
        data: { email: `p${seq}-${TAG}@example.com`, name: 'Same Person', householdId, isDeclaredAdult: true, ...data },
    });
}

/** A household with one lead who has an email and one who has none. */
async function oneReachableLead() {
    const householdId = await household();
    const reachable = await person(householdId, { isHouseholdLead: true });
    const unreachable = await person(householdId, { isHouseholdLead: true, email: null });
    return { householdId, reachable, unreachable };
}

const storedEmail = async (id: number) => (await prisma.person.findUniqueOrThrow({ where: { id }, select: { email: true } })).email;
const isLead = async (id: number) => (await prisma.person.findUniqueOrThrow({ where: { id }, select: { isHouseholdLead: true } })).isHouseholdLead;
const errorOf = async (res: Response) => (await res.json()).error;

let boardId: number;

beforeAll(async () => {
    boardId = (await person(await household(), { isHouseholdLead: true })).id;
    await prisma.person.update({ where: { id: boardId }, data: { isBoardMember: true } });
});

afterAll(async () => {
    const people = await prisma.person.findMany({
        where: { OR: [{ householdId: { in: householdIds } }, { email: { contains: TAG } }] },
        select: { id: true, householdId: true },
    });
    const ids = people.map((p) => p.id);
    const households = [...new Set([...householdIds, ...people.map((p) => p.householdId)])];
    await prisma.program.deleteMany({ where: { OR: [{ id: { in: programIds } }, { leadMentorId: { in: ids } }] } });
    await prisma.auditLog.deleteMany({ where: { OR: [{ actorId: { in: ids } }, { affectedEntityId: { in: ids }, tableName: 'Person' }] } });
    await prisma.account.deleteMany({ where: { userId: { in: ids } } });
    await prisma.person.deleteMany({ where: { id: { in: ids } } });
    await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: households } });
    await prisma.household.deleteMany({ where: { id: { in: households } } });
});

describe('the Board clearing a lead\'s email', () => {
    const put = (id: number, body: unknown) => boardEdit(json(`http://localhost/api/membership-ops/people/${id}`, 'PUT', body), idParams(id));

    it('is refused for the only lead with an email', async () => {
        const { reachable } = await oneReachableLead();
        asBoard();
        const res = await put(reachable.id, { email: '', emailChangeReason: 'Asked' });
        expect(res.status).toBe(409);
        expect(await errorOf(res)).toBe(LEAD_WITH_EMAIL_REQUIRED);
        expect(await storedEmail(reachable.id)).toBe(reachable.email);
    });

    it('goes through when another lead has an email', async () => {
        const householdId = await household();
        const a = await person(householdId, { isHouseholdLead: true });
        await person(householdId, { isHouseholdLead: true });
        asBoard();
        expect((await put(a.id, { email: '', emailChangeReason: 'Asked' })).status).toBe(200);
        expect(await storedEmail(a.id)).toBeNull();
    });

    it('leaves a household that has no lead with an email alone', async () => {
        const householdId = await household();
        const lead = await person(householdId, { isHouseholdLead: true, email: null });
        asBoard();
        expect((await put(lead.id, { name: 'Fixed Name', email: '' })).status).toBe(200);
    });
});

describe('a household edit clearing a lead\'s email', () => {
    const patch = (body: unknown) => memberEdit(json('http://localhost/api/household/member', 'PATCH', body), { params: Promise.resolve({}) });

    it('is refused for the only lead with an email', async () => {
        const { reachable, unreachable } = await oneReachableLead();
        signedInAs(unreachable.id);
        const res = await patch({ personId: reachable.id, email: '' });
        expect(res.status).toBe(409);
        expect(await errorOf(res)).toBe(LEAD_WITH_EMAIL_REQUIRED);
        expect(await storedEmail(reachable.id)).toBe(reachable.email);
    });

    it('lets a lead with no email be one of the leads', async () => {
        const { reachable, unreachable } = await oneReachableLead();
        signedInAs(reachable.id);
        expect((await patch({ personId: unreachable.id, name: 'Second Guardian' })).status).toBe(200);
        expect(await isLead(unreachable.id)).toBe(true);
    });
});

describe('demoting a lead', () => {
    it('is refused for the only lead with an email', async () => {
        const { reachable, unreachable } = await oneReachableLead();
        signedInAs(unreachable.id);
        const res = await demoteLead(json('http://localhost/api/household/lead', 'DELETE', { personId: reachable.id }));
        expect(res.status).toBe(409);
        expect(await errorOf(res)).toBe(LEAD_WITH_EMAIL_REQUIRED);
        expect(await isLead(reachable.id)).toBe(true);
    });

    it('goes through for the lead with no email', async () => {
        const { reachable, unreachable } = await oneReachableLead();
        signedInAs(reachable.id);
        expect((await demoteLead(json('http://localhost/api/household/lead', 'DELETE', { personId: unreachable.id }))).status).toBe(200);
        expect(await isLead(unreachable.id)).toBe(false);
    });
});

describe('the Board moving a lead out', () => {
    it('is refused for the only lead with an email', async () => {
        const { reachable } = await oneReachableLead();
        asBoard();
        const res = await boardMove(json(`http://localhost/api/membership-ops/people/${reachable.id}/household`, 'POST', { createNew: true }), idParams(reachable.id));
        expect(res.status).toBe(409);
        expect(await errorOf(res)).toBe(LEAD_WITH_EMAIL_REQUIRED);
        expect(await isLead(reachable.id)).toBe(true);
    });
});

describe('a merge', () => {
    const board = () => ({ id: boardId, isSysadmin: false, isBoardMember: true }) as AuthenticatedUser;

    it('is refused when the household\'s only lead with an email takes an email-less identity', async () => {
        const { reachable } = await oneReachableLead();
        const merge = await person(await ledHousehold(), { email: null, googleId: `g${seq}-${TAG}` });
        const refused = await prepareMerge(board(), reachable.id, merge.id, { identity: 'merge' }, 'Same person');
        expect(refused).toEqual({ refused: { status: 409, error: LEAD_WITH_EMAIL_REQUIRED } });
    });
});

describe('answering no to the household question', () => {
    it('is refused for the only lead with an email', async () => {
        const householdId = await household();
        await person(householdId, { isHouseholdLead: true, email: null });
        const added = await person(householdId, { isHouseholdLead: true, householdJoinPending: true });
        signedInAs(added.id, { householdJoinPending: true });

        const res = await answerQuestion(json('http://localhost/api/profile/household-question', 'POST', { join: false }));
        expect(res.status).toBe(409);
        expect(await storedEmail(added.id)).toBe(added.email);
    });
});

describe('granting membership', () => {
    it('is refused while no lead has an email, a name-only household included', async () => {
        const householdId = await household();
        await person(householdId, { isHouseholdLead: true, email: null });
        const { grantMembership } = await import('@/lib/membership/grant');
        await expect(grantMembership(householdId, { actorId: boardId, reason: 'Comp' }, 2099, 'NONE')).rejects.toThrow(GRANT_NEEDS_LEAD_EMAIL);
        expect(await prisma.orgMembership.count({ where: { householdId } })).toBe(0);
    });
});

describe('an archived household', () => {
    it('is left alone when its only lead with an email loses it', async () => {
        const { householdId, reachable } = await oneReachableLead();
        await prisma.household.update({ where: { id: householdId }, data: { archivedAt: new Date() } });
        const { leavesNoLeadWithEmail } = await import('@/lib/household/leads');
        expect(await leavesNoLeadWithEmail(prisma, householdId, reachable.id, { email: null })).toBe(false);
    });
});

describe('starting the next run', () => {
    it('refuses to copy a leader with no email', async () => {
        const leader = await person(await ledHousehold(), { email: null });
        const previous = await prisma.program.create({
            data: { ...fixtureProgramName(`${TAG} program ${++seq}`), appliesToYear: 2099, startAt: new Date('2099-01-01'), endAt: new Date('2099-03-31'), phase: 'FINISHED', leadMentorId: leader.id },
        });
        programIds.push(previous.id);

        await expect(startNextRun(previous.id, { startAt: '2099-04-01', endAt: '2099-06-30', appliesToYear: 2099, free: true }, { id: boardId, isBoardMember: true }))
            .rejects.toMatchObject({ status: 400, message: LEADER_NEEDS_EMAIL });
        expect(await prisma.program.count({ where: { previousRunId: previous.id } })).toBe(0);
    });
});
