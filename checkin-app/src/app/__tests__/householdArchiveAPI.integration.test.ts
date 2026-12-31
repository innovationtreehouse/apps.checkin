/**
 * @jest-environment node
 */
/**
 * Board "Archive household" / "Unarchive" on POST /api/membership-ops/households/[id]/archive and /unarchive:
 * Board only, each refusal, what an archive closes, and that unarchive leaves it closed.
 * Reads and writes as the DML role, so row security binds every query here.
 */
import { getServerSession } from 'next-auth/next';
import type { NextRequest } from 'next/server';
import type PrismaSingleton from '@/lib/prisma';
import type * as FixtureClientModule from '@/lib/dev/fixtureClient';
import type * as ArchiveRoute from '@/app/api/membership-ops/households/[id]/archive/route';
import type * as Archived from '@/lib/household/archived';
import type * as BoardSettingsHelpers from '@/test-helpers/boardSettings';

import { TEST_MEMBERSHIP_YEAR } from '@/test-helpers/membershipYear';
import { deleteMembershipsWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';
import { fixtureProgramName } from '@/test-helpers/programName';
import { applicationTracks } from '@/test-helpers/applicationTracks';
import { householdWithLead } from '@/test-helpers/householdLead';
jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));

process.env.DATABASE_URL = process.env.DML_DATABASE_URL;

const TAG = `household-archive-api-${Date.now()}`;

let prisma: typeof PrismaSingleton;
let fixtureClient: typeof FixtureClientModule.fixtureClient;
let archivePOST: typeof ArchiveRoute.POST;
let unarchivePOST: typeof ArchiveRoute.POST;
let withArchivedHouseholds: typeof Archived.withArchivedHouseholds;
let setMembershipYearBoundary: typeof BoardSettingsHelpers.setMembershipYearBoundary;
let boardId: number;
let sysadminId: number;
const householdIds: number[] = [];

function post(id: number, { archive }: { archive: boolean }) {
    const action = archive ? 'archive' : 'unarchive';
    return (archive ? archivePOST : unarchivePOST)(
        new Request(`http://localhost:4000/api/membership-ops/households/${id}/${action}`, { method: 'POST' }) as unknown as NextRequest,
        { params: Promise.resolve({ id: String(id) }) },
    );
}

const asBoard = () => (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });

let seq = 0;
async function household(status?: 'NONE' | 'ACTIVE' | 'DENIED' | 'REVOKED') {
    seq += 1;
    const person = await fixtureClient.person.create({
        data: { email: `p${seq}-${TAG}@example.com`, name: `Member ${seq}`, isHouseholdLead: true, household: { create: { name: `HH ${seq} ${TAG}` } } },
    });
    householdIds.push(person.householdId);
    const membership = status ? await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: person.householdId, status } }) : null;
    return { householdId: person.householdId, personId: person.id, membershipId: membership?.id ?? 0 };
}

async function program(data: { phase?: 'FINISHED'; leadMentorId?: number; appliesToYear?: number } = {}) {
    const now = new Date();
    return prisma.program.create({
        data: { ...fixtureProgramName(`Program ${TAG}`), startAt: now, endAt: new Date(now.getTime() + 30 * 86400000), appliesToYear: now.getUTCFullYear(), leadMentorId: sysadminId, ...data },
    });
}

async function archivedAt(id: number) {
    return withArchivedHouseholds((tx) => tx.household.findUnique({ where: { id }, select: { archivedAt: true } }));
}

async function expectRefused(id: number, text: string) {
    asBoard();
    const res = await post(id, { archive: true });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain(text);
    expect((await archivedAt(id))?.archivedAt).toBeNull();
}

beforeAll(async () => {
    prisma = (await import('@/lib/prisma')).default;
    fixtureClient = (await import('@/lib/dev/fixtureClient')).fixtureClient;
    ({ POST: archivePOST } = await import('@/app/api/membership-ops/households/[id]/archive/route'));
    ({ POST: unarchivePOST } = await import('@/app/api/membership-ops/households/[id]/unarchive/route'));
    ({ withArchivedHouseholds } = await import('@/lib/household/archived'));
    ({ setMembershipYearBoundary } = await import('@/test-helpers/boardSettings'));
    const board = await fixtureClient.person.create({
        data: { email: `board-${TAG}@example.com`, name: 'Board', isBoardMember: true, isHouseholdLead: true, household: { create: { name: `Board HH ${TAG}` } } },
    });
    boardId = board.id;
    householdIds.push(board.householdId);
    const sysadmin = await fixtureClient.person.create({
        data: { email: `sysadmin-${TAG}@example.com`, name: 'Sysadmin', isSysadmin: true, householdId: await householdWithLead(fixtureClient, { name: `Sysadmin HH ${TAG}` }) },
    });
    sysadminId = sysadmin.id;
    householdIds.push(sysadmin.householdId);
});

afterAll(async () => {
    const people = await prisma.person.findMany({ where: { email: { contains: TAG } }, select: { id: true } });
    const personIds = people.map((p) => p.id);
    await prisma.auditLog.deleteMany({ where: { actorId: { in: personIds } } });
    await deleteProcessesWithDependents(fixtureClient, { where: { orgMembership: { householdId: { in: householdIds } } } });
    await deleteProcessesWithDependents(fixtureClient, { where: { subjectPersonId: { in: personIds } } });
    await fixtureClient.programParticipant.deleteMany({ where: { personId: { in: personIds } } });
    await prisma.programVolunteer.deleteMany({ where: { personId: { in: personIds } } });
    await prisma.programAdministrator.deleteMany({ where: { personId: { in: personIds } } });
    await prisma.programInstance.deleteMany({ where: { program: { name: `Program ${TAG}` } } });
    await prisma.program.deleteMany({ where: { name: `Program ${TAG}` } });
    await prisma.personRole.deleteMany({ where: { personId: { in: personIds } } });
    await prisma.budgetOwnerTreasurer.deleteMany({ where: { budgetOwner: { name: `Bucket ${TAG}` } } });
    await prisma.budgetOwner.deleteMany({ where: { name: `Bucket ${TAG}` } });
    await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: householdIds } });
    await prisma.person.deleteMany({ where: { householdId: { in: householdIds } } });
    await withArchivedHouseholds((tx) => tx.household.deleteMany({ where: { id: { in: householdIds } } }));
});

describe('who may archive', () => {
    it('refuses a sysadmin who is not on the Board', async () => {
        const { householdId } = await household();
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: sysadminId, isSysadmin: true } });
        const res = await post(householdId, { archive: true });
        expect(res.status).toBe(403);
        expect((await archivedAt(householdId))?.archivedAt).toBeNull();
    });

    it('refuses a sysadmin who is not on the Board an unarchive', async () => {
        const { householdId } = await household();
        asBoard();
        expect((await post(householdId, { archive: true })).status).toBe(200);
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: sysadminId, isSysadmin: true } });
        expect((await post(householdId, { archive: false })).status).toBe(403);
        expect((await archivedAt(householdId))?.archivedAt).not.toBeNull();
    });
});

describe('archive refusals', () => {
    it('refuses a household with a current Treehouse membership', async () => {
        const { householdId } = await household('ACTIVE');
        await expectRefused(householdId, 'current Treehouse membership');
    });

    it('refuses a household with a current program enrollment', async () => {
        const { householdId, personId } = await household();
        await fixtureClient.programParticipant.create({ data: { programId: (await program()).id, personId } });
        await expectRefused(householdId, 'enrolled in a program');
    });

    it('refuses a household whose member holds a role', async () => {
        const { householdId, personId } = await household();
        await prisma.personRole.create({ data: { personId, role: 'KEYHOLDER' } });
        await expectRefused(householdId, 'holds a role');
    });

    it('refuses a household whose member volunteers on a program not yet finished', async () => {
        const { householdId, personId } = await household();
        await prisma.programVolunteer.create({ data: { programId: (await program()).id, personId } });
        await expectRefused(householdId, 'volunteers on or leads');
    });

    it('refuses a household whose member leads a program not yet finished', async () => {
        const { householdId, personId } = await household();
        await program({ leadMentorId: personId });
        await expectRefused(householdId, 'volunteers on or leads');
    });

    it('refuses a household whose member leads a program run not yet finished', async () => {
        const { householdId, personId } = await household();
        const finished = await program({ phase: 'FINISHED' });
        await prisma.programInstance.create({ data: { programId: finished.id, name: `Run ${TAG}`, leadMentorId: personId } });
        await expectRefused(householdId, 'volunteers on or leads');
    });

    it('archives a household whose member was enrolled in, volunteered on and led only finished programs', async () => {
        const { householdId, personId } = await household();
        const finished = await program({ phase: 'FINISHED', leadMentorId: personId });
        await fixtureClient.programParticipant.create({ data: { programId: finished.id, personId } });
        await prisma.programVolunteer.create({ data: { programId: finished.id, personId } });
        await prisma.programInstance.create({ data: { programId: finished.id, name: `Run ${TAG}`, leadMentorId: personId, phase: 'FINISHED' } });
        asBoard();
        expect((await post(householdId, { archive: true })).status).toBe(200);
        expect((await archivedAt(householdId))?.archivedAt).not.toBeNull();
    });

    describe('with a membership-year boundary of 1 September', () => {
        let restoreSettings: () => Promise<void>;
        beforeAll(async () => {
            restoreSettings = await setMembershipYearBoundary();
        });
        afterAll(() => restoreSettings());

        it('refuses a household whose member administers a program in the current membership year', async () => {
            const { householdId, personId } = await household();
            await prisma.programAdministrator.create({ data: { programId: (await program()).id, personId } });
            await expectRefused(householdId, 'administrator of a program');
        });

        it('refuses a household whose member administers a finished program in a future membership year', async () => {
            const { householdId, personId } = await household();
            const future = await program({ phase: 'FINISHED', appliesToYear: new Date().getUTCFullYear() + 1 });
            await prisma.programAdministrator.create({ data: { programId: future.id, personId } });
            await expectRefused(householdId, 'administrator of a program');
        });

        it('archives a household whose member administered only a program in a past membership year', async () => {
            const { householdId, personId } = await household();
            await prisma.programAdministrator.create({ data: { programId: (await program({ appliesToYear: 2000 })).id, personId } });
            asBoard();
            expect((await post(householdId, { archive: true })).status).toBe(200);
            expect((await archivedAt(householdId))?.archivedAt).not.toBeNull();
        });
    });

    it('refuses a household whose member owns a bucket', async () => {
        const { householdId, personId } = await household();
        await prisma.budgetOwner.create({ data: { name: `Bucket ${TAG}`, ownerId: personId } });
        await expectRefused(householdId, 'owns a bucket');
    });

    it('refuses a household whose member is a treasurer of a bucket', async () => {
        const { householdId, personId } = await household();
        await prisma.budgetOwner.create({ data: { name: `Bucket ${TAG}`, treasurers: { create: { personId } } } });
        await expectRefused(householdId, 'treasurer of a bucket');
    });

    it('archives a household whose only bucket positions are on archived buckets', async () => {
        const { householdId, personId } = await household();
        await prisma.budgetOwner.create({ data: { name: `Bucket ${TAG}`, ownerId: personId, archivedAt: new Date() } });
        await prisma.budgetOwner.create({ data: { name: `Bucket ${TAG}`, archivedAt: new Date(), treasurers: { create: { personId } } } });
        asBoard();
        expect((await post(householdId, { archive: true })).status).toBe(200);
        expect((await archivedAt(householdId))?.archivedAt).not.toBeNull();
    });

    it('refuses a denied household', async () => {
        const { householdId } = await household('DENIED');
        await expectRefused(householdId, 'denied household cannot be archived');
    });

    it('refuses while an application has a payment with no recorded refund', async () => {
        const { householdId, membershipId } = await household('NONE');
        await fixtureClient.orgMembershipProcess.create({
            data: { orgMembershipId: membershipId, kind: 'INITIAL', membershipYear: TEST_MEMBERSHIP_YEAR, ...applicationTracks('INITIAL', 'PENDING_BG_CLEARANCE'), paidAt: new Date() },
        });
        await expectRefused(householdId, 'payment recorded');
    });

    it('treats a fee that bought a membership as settled', async () => {
        const { householdId, membershipId } = await household('REVOKED');
        await fixtureClient.orgMembershipProcess.create({
            data: { orgMembershipId: membershipId, kind: 'INITIAL', membershipYear: TEST_MEMBERSHIP_YEAR, ...applicationTracks('INITIAL', 'ACTIVE'), paidAt: new Date() },
        });
        asBoard();
        expect((await post(householdId, { archive: true })).status).toBe(200);
    });
});

describe('archive and unarchive', () => {
    it('closes the open blocked application, keeps the rejection, ignores per-person kinds, and unarchive leaves it closed', async () => {
        const { householdId, personId, membershipId } = await household('NONE');
        const blocked = await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: membershipId, kind: 'INITIAL', membershipYear: TEST_MEMBERSHIP_YEAR, ...applicationTracks('INITIAL', 'BLOCKED') } });
        const personBg = await fixtureClient.orgMembershipProcess.create({ data: { kind: 'PERSON_BG', ...applicationTracks('PERSON_BG', 'PENDING_BG_REVIEW'), subjectPersonId: personId } });

        asBoard();
        const res = await post(householdId, { archive: true });
        expect(res.status).toBe(200);
        expect((await res.json()).household.archivedAt).not.toBeNull();

        // Row security now hides it from a read that did not opt in.
        expect(await prisma.household.findUnique({ where: { id: householdId } })).toBeNull();

        const closed = await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: blocked.id } });
        expect(closed).toMatchObject({ status: 'ARCHIVED', archivedFromStatus: 'BLOCKED' });
        expect((await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: personBg.id } })).status).toBe('PENDING_BG_REVIEW');

        const audits = await prisma.auditLog.findMany({ where: { actorId: boardId, OR: [{ tableName: 'Household', affectedEntityId: householdId }, { tableName: 'OrgMembershipProcess', affectedEntityId: blocked.id }] } });
        expect(audits.map((a) => [a.tableName, a.oldData])).toEqual(expect.arrayContaining([
            ['OrgMembershipProcess', { status: 'BLOCKED' }],
            ['Household', { archivedAt: null }],
        ]));

        asBoard();
        expect((await post(householdId, { archive: true })).status).toBe(409);

        asBoard();
        const undo = await post(householdId, { archive: false });
        expect(undo.status).toBe(200);
        expect((await prisma.household.findUnique({ where: { id: householdId } }))?.archivedAt).toBeNull();
        expect((await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: blocked.id } })).status).toBe('ARCHIVED');
    });

    it("leaves a member's own open agreement open while it closes the household's application", async () => {
        const { householdId, membershipId } = await household('NONE');
        const adult = await fixtureClient.person.create({ data: { email: `adult-${TAG}@example.com`, name: 'Adult', isDeclaredAdult: true, householdId } });
        const process = (data: { kind: 'INITIAL'; orgMembershipId: number } | { kind: 'PERSON_AGREEMENT'; subjectPersonId: number }) =>
            fixtureClient.orgMembershipProcess.create({ data: { membershipYear: TEST_MEMBERSHIP_YEAR, ...applicationTracks(data.kind, 'PENDING_EXTERNAL_ACTION'), ...data } });
        const application = await process({ kind: 'INITIAL', orgMembershipId: membershipId });
        const agreement = await process({ kind: 'PERSON_AGREEMENT', subjectPersonId: adult.id });

        asBoard();
        expect((await post(householdId, { archive: true })).status).toBe(200);

        const statusOf = async (id: number) => (await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id } })).status;
        expect(await statusOf(application.id)).toBe('ARCHIVED');
        expect(await statusOf(agreement.id)).toBe('PENDING_EXTERNAL_ACTION');
    });

    it('archives a household with no membership record', async () => {
        const { householdId } = await household();
        asBoard();
        expect((await post(householdId, { archive: true })).status).toBe(200);
        expect((await archivedAt(householdId))?.archivedAt).not.toBeNull();
    });

    it('refuses to unarchive a household that is not archived', async () => {
        const { householdId } = await household();
        asBoard();
        expect((await post(householdId, { archive: false })).status).toBe(409);
    });
});
