/**
 * @jest-environment node
 */
/**
 * A program's leader appoints and removes its administrators, through the route and
 * against real Postgres: what is stored, audited and shown, a second appointment, and
 * that an administrator may not appoint another. The eligibility rules are covered in
 * administrators.test.ts.
 */
import type { NextRequest } from 'next/server';
import { getServerSession } from 'next-auth/next';
import { DELETE, POST } from '@/app/api/programs/[id]/administrators/route';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { openPersonAgreementOnEngage } from '@/lib/membership/personAgreementTriggers';
import { setBgRecheckPolicy } from '@/test-helpers/boardSettings';
import { deleteMembershipsWithDependents } from '@/test-helpers/membershipCleanup';
import { fixtureProgramName } from '@/test-helpers/programName';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/membership/personAgreementTriggers', () => ({
    ...jest.requireActual('@/lib/membership/personAgreementTriggers'),
    openPersonAgreementOnEngage: jest.fn().mockResolvedValue(null),
}));

const TAG = 'program-administrators-it';
const YEAR = new Date().getUTCFullYear();

let restoreBoardSettings: () => Promise<void> = async () => {};
let seq = 0;
let leader: { id: number };

/** Someone who meets every requirement, in a household of their own. */
async function person() {
    seq += 1;
    const { id: householdId } = await prisma.household.create({ data: { name: `${TAG} HH ${seq}` } });
    await fixtureClient.orgMembership.create({ data: { memberSince: new Date('2026-01-01'), householdId, status: 'ACTIVE' } });
    return fixtureClient.person.create({
        data: { name: `Person ${seq}`, email: `p${seq}-${TAG}@example.com`, householdId, isHouseholdLead: true, dateOfBirth: new Date('1985-04-01'), lastBackgroundCheck: new Date() },
        select: { id: true, name: true },
    });
}

async function program() {
    seq += 1;
    return prisma.program.create({
        data: {
            ...fixtureProgramName(`${TAG} program ${seq}`), leadMentorId: leader.id, phase: 'RUNNING', appliesToYear: YEAR,
            startAt: new Date(Date.UTC(YEAR, 9, 1)), endAt: new Date(Date.UTC(YEAR, 10, 30)),
        },
    });
}

const signIn = (id: number) => (getServerSession as jest.Mock).mockResolvedValue({ user: { id, isSysadmin: false, isBoardMember: false } });
const ctx = (programId: number) => ({ params: Promise.resolve({ id: String(programId) }) });
const appoint = (programId: number, personId: number) => POST(
    new Request(`http://localhost/api/programs/${programId}/administrators`, { method: 'POST', body: JSON.stringify({ personId }) }) as unknown as NextRequest,
    ctx(programId),
);
const remove = (programId: number, personId: number) => DELETE(
    new Request(`http://localhost/api/programs/${programId}/administrators?personId=${personId}`, { method: 'DELETE' }) as unknown as NextRequest,
    ctx(programId),
);
const stored = async (programId: number) =>
    (await prisma.programAdministrator.findMany({ where: { programId }, select: { personId: true } })).map((a) => a.personId);
const audits = (personId: number, action: 'CREATE' | 'DELETE') =>
    prisma.auditLog.findMany({ where: { tableName: 'ProgramAdministrator', affectedEntityId: personId, action } });

async function wipe() {
    const programs = (await prisma.program.findMany({ where: { name: { contains: TAG } }, select: { id: true } })).map((p) => p.id);
    await prisma.programAdministrator.deleteMany({ where: { programId: { in: programs } } });
    await prisma.program.deleteMany({ where: { id: { in: programs } } });
    const households = (await prisma.household.findMany({ where: { name: { contains: TAG } }, select: { id: true } })).map((h) => h.id);
    const people = (await prisma.person.findMany({ where: { householdId: { in: households } }, select: { id: true } })).map((p) => p.id);
    await prisma.auditLog.deleteMany({ where: { actorId: { in: people } } });
    await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: households } });
    await prisma.person.deleteMany({ where: { id: { in: people } } });
    await prisma.household.deleteMany({ where: { id: { in: households } } });
}

beforeAll(async () => {
    restoreBoardSettings = await setBgRecheckPolicy();
    await wipe();
    leader = await person();
});

afterAll(async () => {
    await wipe();
    await restoreBoardSettings();
    await prisma.$disconnect();
});

beforeEach(() => {
    jest.clearAllMocks();
    signIn(leader.id);
});

describe('appointing', () => {
    it('stores and audits the administrator, asks for their agreement, and shows the leader no contact details', async () => {
        const { id: programId } = await program();
        const administrator = await person();

        const res = await appoint(programId, administrator.id);

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.administrator).toMatchObject({ programId, personId: administrator.id, person: { name: administrator.name } });
        expect(JSON.stringify(body)).not.toContain('@example.com');
        expect(await stored(programId)).toEqual([administrator.id]);
        expect(await audits(administrator.id, 'CREATE')).toEqual([
            expect.objectContaining({ actorId: leader.id, secondaryAffectedEntity: programId }),
        ]);
        expect(openPersonAgreementOnEngage).toHaveBeenCalledWith(administrator.id);
    });

    it('is refused for a person who does not exist', async () => {
        const { id: programId } = await program();
        expect((await appoint(programId, 2147483647)).status).toBe(404);
    });

    it('a second time is a 409 that keeps the one row and writes no second audit row', async () => {
        const { id: programId } = await program();
        const administrator = await person();
        expect((await appoint(programId, administrator.id)).status).toBe(200);

        const res = await appoint(programId, administrator.id);

        expect(res.status).toBe(409);
        expect((await res.json()).error).toMatch(/already administers/);
        expect(await stored(programId)).toEqual([administrator.id]);
        expect(await audits(administrator.id, 'CREATE')).toHaveLength(1);
    });

    it('is refused to an administrator, who may not appoint another', async () => {
        const { id: programId } = await program();
        const administrator = await person();
        const friend = await person();
        await appoint(programId, administrator.id);
        signIn(administrator.id);

        expect((await appoint(programId, friend.id)).status).toBe(403);
        expect(await stored(programId)).toEqual([administrator.id]);
    });
});

describe('removing', () => {
    it('deletes and audits only the person named', async () => {
        const { id: programId } = await program();
        const leaving = await person();
        const staying = await person();
        await appoint(programId, leaving.id);
        await appoint(programId, staying.id);

        expect((await remove(programId, leaving.id)).status).toBe(200);

        expect(await stored(programId)).toEqual([staying.id]);
        expect(await audits(leaving.id, 'DELETE')).toEqual([
            expect.objectContaining({ actorId: leader.id, secondaryAffectedEntity: programId }),
        ]);
    });

    it('is a 404 with no audit row for someone who does not administer this program', async () => {
        const here = await program();
        const elsewhere = await program();
        const administrator = await person();
        await appoint(elsewhere.id, administrator.id);

        expect((await remove(here.id, administrator.id)).status).toBe(404);
        expect(await stored(elsewhere.id)).toEqual([administrator.id]);
        expect(await audits(administrator.id, 'DELETE')).toHaveLength(0);
    });
});
