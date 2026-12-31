/**
 * @jest-environment node
 */
/**
 * Integration tests for the board's "Close application" (archive in code) on a
 * long-idle, unpaid process (drops off the board list, audit row): refuses paid,
 * BLOCKED, PENDING_BG_CLEARANCE and ACTIVE (409), the actor's own household (403),
 * non-board (403); idempotent no-op.
 * Also the applicant side: a disposed process is terminal — a returning applicant
 * sees a clean slate, can file a fresh application (past the partial unique index),
 * and cannot resume or submit the archived one.
 *
 * Also covers "Reopen" (unarchive): round-trips back to the status captured on the
 * row at close time, re-runs the external advance, and refuses when there's nothing
 * to restore, the household is DENIED, or another application is open.
 *
 * And "Record refund": PENDING_BG_CLEARANCE → PENDING_PAYMENT clearing paidAt; every
 * other paid open step, BLOCKED included, only loses paidAt. With close, that gives the
 * board an exit from every open household application, legacy steps included.
 */

import { POST as ARCHIVE } from '@/app/api/membership-ops/applications/archive/route';
import { POST as UNARCHIVE } from '@/app/api/membership-ops/applications/unarchive/route';
import { GET as ADMIN_LIST } from '@/app/api/membership-ops/applications/route';
import { getIntakeState, startIntake, submitIntake } from '@/lib/membership/intake';
import { recordRefund } from '@/lib/membership/refund';
import { activateByProcessId } from '@/lib/membership/payment';
import { todoCounts } from '@/lib/nav/todoCounts';
import type { AuthenticatedUser } from '@/types/auth';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { setMembershipYearBoundary } from '@/test-helpers/boardSettings';
import { getServerSession } from 'next-auth/next';
import { TEST_MEMBERSHIP_YEAR } from '@/test-helpers/membershipYear';
import { deleteMembershipsWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';
import { applicationTracks } from '@/test-helpers/applicationTracks';
import { householdWithLead } from '@/test-helpers/householdLead';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));

const TAG = 'membership-archive-test';

function asBoard(id: number) {
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id, isSysadmin: false, isBoardMember: true } });
}
function asUser(id: number) {
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id, isSysadmin: false, isBoardMember: false } });
}
function req(body: unknown) {
    return new Request('http://localhost:4000/api/membership-ops/applications/archive', {
        method: 'POST',
        body: JSON.stringify(body),
    }) as unknown as Parameters<typeof ARCHIVE>[0];
}
function unarchiveReq(body: unknown) {
    return new Request('http://localhost:4000/api/membership-ops/applications/unarchive', {
        method: 'POST',
        body: JSON.stringify(body),
    }) as unknown as Parameters<typeof UNARCHIVE>[0];
}
function listReq() {
    return new Request('http://localhost:4000/api/membership-ops/applications') as unknown as Parameters<typeof ADMIN_LIST>[0];
}
function archivedListReq() {
    return new Request('http://localhost:4000/api/membership-ops/applications?archived=1') as unknown as Parameters<typeof ADMIN_LIST>[0];
}

type Status = 'INTAKE' | 'PENDING_RENEWAL' | 'PENDING_EXTERNAL_ACTION' | 'PENDING_BG_REVIEW' | 'PENDING_PAYMENT' | 'PENDING_BG_CLEARANCE' | 'BLOCKED' | 'ACTIVE' | 'RENEWAL_PENDING_BG';
async function makeProcess(
    label: string,
    status: Status,
    extra: { paidAt?: Date; membershipStatus?: 'NONE' | 'DENIED'; kind?: 'INITIAL' | 'RENEWAL' } = {},
) {
    const hh = await prisma.household.create({ data: { name: `${label} ${TAG}` } });
    const m = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: hh.id, status: extra.membershipStatus ?? 'NONE' } });
    const p = await prisma.orgMembershipProcess.create({ data: { orgMembershipId: m.id, kind: extra.kind ?? 'INITIAL', membershipYear: TEST_MEMBERSHIP_YEAR, status, paidAt: extra.paidAt ?? null } });
    return { householdId: hh.id, membershipId: m.id, processId: p.id };
}

// A full applicant household: a lead (guardian) + membership + INITIAL process,
// so the intake service (getIntakeState/startIntake/submitIntake) can run.
async function makeApplicant(label: string, status: 'INTAKE' | 'PENDING_PAYMENT') {
    const hh = await prisma.household.create({ data: { name: `${label} ${TAG}` } });
    const lead = await fixtureClient.person.create({ data: { name: `${label} Parent`, householdId: hh.id, isHouseholdLead: true, isDeclaredAdult: true } });
    const m = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: hh.id, status: 'NONE' } });
    const p = await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: m.id, kind: 'INITIAL', membershipYear: TEST_MEMBERSHIP_YEAR, ...applicationTracks('INITIAL', status) } });
    return { householdId: hh.id, membershipId: m.id, userId: lead.id, processId: p.id };
}

async function wipe() {
    const hhs = await prisma.household.findMany({ where: { name: { contains: TAG } }, select: { id: true } });
    const ids = hhs.map((h) => h.id);
    if (ids.length) {
        await deleteProcessesWithDependents(fixtureClient, { where: { OR: [{ orgMembership: { householdId: { in: ids } } }, { requestedForHouseholdId: { in: ids } }] } });
        await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: ids } });
        await prisma.person.deleteMany({ where: { householdId: { in: ids } } });
        await prisma.household.deleteMany({ where: { id: { in: ids } } });
    }
    await prisma.person.deleteMany({ where: { household: { householdMembers: { some: { email: { contains: TAG } } } } } });
}

describe('Membership application archive API', () => {
    let boardId: number, plainId: number;

    let restoreBoardSettings: () => Promise<void> = async () => {};

    beforeAll(async () => {
        await wipe();
        restoreBoardSettings = await setMembershipYearBoundary();
        boardId = (await fixtureClient.person.create({ data: { name: 'board', email: `board-${TAG}@example.com`, isBoardMember: true, isHouseholdLead: true, household: { create: { name: `board HH ${TAG}` } } } })).id;
        plainId = (await fixtureClient.person.create({ data: { name: 'plain', email: `plain-${TAG}@example.com`, householdId: await householdWithLead(fixtureClient, { name: `plain HH ${TAG}` }) } })).id;
    });

    afterAll(async () => {
        await wipe();
        await restoreBoardSettings();
        await prisma.$disconnect();
    });

    it.each(['INTAKE', 'PENDING_EXTERNAL_ACTION', 'PENDING_PAYMENT'] as const)(
        'board archives a stale %s process → status ARCHIVED, drops off the list, audit written',
        async (status) => {
            const { processId } = await makeProcess(`Stale-${status}`, status);
            asBoard(boardId);
            const res = await ARCHIVE(req({ processId }) as never);
            expect(res.status).toBe(200);

            // Transitions to the terminal ARCHIVED status (single declarative axis).
            const after = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
            expect(after?.status).toBe('ARCHIVED');

            // No longer surfaces on the board applications list.
            const listRes = await ADMIN_LIST(listReq() as never);
            const listed = (await listRes.json()).processes.map((p: { id: number }) => p.id);
            expect(listed).not.toContain(processId);

            // The audit row captures who + the phase it was archived from.
            const audit = await prisma.auditLog.findFirst({ where: { tableName: 'OrgMembershipProcess', affectedEntityId: processId }, orderBy: { id: 'desc' } });
            expect(audit?.actorId).toBe(boardId);
            expect(audit?.oldData).toMatchObject({ status });
            expect(audit?.newData).toMatchObject({ status: 'ARCHIVED' });
        },
    );

    it('refuses to archive an ACTIVE membership (409 wrong_phase), state unchanged', async () => {
        const { processId } = await makeProcess('Active', 'ACTIVE');
        asBoard(boardId);
        const res = await ARCHIVE(req({ processId }) as never);
        expect(res.status).toBe(409);
        expect((await res.json()).code).toBe('wrong_phase');
        const after = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
        expect(after?.status).toBe('ACTIVE');
    });

    it.each([
        ['a paid PENDING_PAYMENT', 'PENDING_PAYMENT', new Date()],
        ['a BLOCKED', 'BLOCKED', undefined],
        ['a paid PENDING_BG_CLEARANCE', 'PENDING_BG_CLEARANCE', new Date()],
    ] as const)('refuses to close %s application (409 wrong_phase), state unchanged', async (_label, status, paidAt) => {
        const { processId } = await makeProcess(`NoClose-${status}`, status, { paidAt });
        asBoard(boardId);
        const res = await ARCHIVE(req({ processId }) as never);
        expect(res.status).toBe(409);
        expect((await res.json()).code).toBe('wrong_phase');
        expect((await prisma.orgMembershipProcess.findUnique({ where: { id: processId } }))?.status).toBe(status);
    });

    it('refuses to close or reopen your own household application (403)', async () => {
        const { householdId, processId } = await makeProcess('OwnHH', 'INTAKE');
        await fixtureClient.person.create({ data: { name: 'own lead', isHouseholdLead: true, householdId } });
        const selfBoard = await fixtureClient.person.create({ data: { name: 'self board', isBoardMember: true, householdId } });
        asBoard(selfBoard.id);
        expect((await ARCHIVE(req({ processId }) as never)).status).toBe(403);
        expect((await prisma.orgMembershipProcess.findUnique({ where: { id: processId } }))?.status).toBe('INTAKE');

        await fixtureClient.orgMembershipProcess.update({ where: { id: processId }, data: { ...applicationTracks('INITIAL', 'ARCHIVED'), archivedFromStatus: 'INTAKE' } });
        expect((await UNARCHIVE(unarchiveReq({ processId }) as never)).status).toBe(403);
        expect((await prisma.orgMembershipProcess.findUnique({ where: { id: processId } }))?.status).toBe('ARCHIVED');
    });

    it('rejects a non-board user (403)', async () => {
        const { processId } = await makeProcess('Forbidden', 'INTAKE');
        asUser(plainId);
        const res = await ARCHIVE(req({ processId }) as never);
        expect(res.status).toBe(403);
        const after = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
        expect(after?.status).toBe('INTAKE');
    });

    it('archiving an already-archived process is an idempotent no-op (200, no second audit)', async () => {
        const { processId } = await makeProcess('Idempotent', 'INTAKE');
        asBoard(boardId);
        await ARCHIVE(req({ processId }) as never);
        const auditCount = () => prisma.auditLog.count({ where: { tableName: 'OrgMembershipProcess', affectedEntityId: processId } });
        const before = await auditCount();

        const res = await ARCHIVE(req({ processId }) as never);
        expect(res.status).toBe(200);
        const second = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
        expect(second?.status).toBe('ARCHIVED');
        expect(await auditCount()).toBe(before);
    });

    it('archiving a non-existent process returns 404 not_found', async () => {
        asBoard(boardId);
        const res = await ARCHIVE(req({ processId: 999999999 }) as never);
        expect(res.status).toBe(404);
        expect((await res.json()).code).toBe('not_found');
    });

    // --- applicant side: a disposed process is terminal ---

    it('after archive, the applicant sees a clean slate and can file a fresh application', async () => {
        const { userId, processId, membershipId } = await makeApplicant('Returning', 'INTAKE');
        asBoard(boardId);
        await ARCHIVE(req({ processId }) as never);

        // Clean slate: the disposed process no longer surfaces as in-flight.
        const state = await getIntakeState(userId);
        expect(state.process).toBeNull();

        // Start again → a brand-new process, not the archived one, and no P2002 from
        // the partial unique index (ARCHIVED isn't in its in-flight status set, so
        // the disposed row no longer occupies the one-in-flight slot).
        const fresh = await startIntake(userId);
        expect(fresh.id).not.toBe(processId);
        expect(fresh.status).toBe('INTAKE');
        expect(fresh.orgMembershipId).toBe(membershipId);

        // The archived process is untouched — still on record, terminal ARCHIVED.
        const old = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
        expect(old?.status).toBe('ARCHIVED');
    });

    it('a board-archived INTAKE cannot be resumed or submitted', async () => {
        const { userId, processId } = await makeApplicant('NoResume', 'INTAKE');
        asBoard(boardId);
        await ARCHIVE(req({ processId }) as never);

        // startIntake must not hand back the archived process — it opens a new one.
        const started = await startIntake(userId);
        expect(started.id).not.toBe(processId);

        // submitIntake only ever targets a live INTAKE — archive the fresh one too
        // and confirm submit finds no process to act on.
        await fixtureClient.orgMembershipProcess.update({ where: { id: started.id }, data: applicationTracks('INITIAL', 'ARCHIVED') });
        await expect(submitIntake(userId)).rejects.toMatchObject({ code: 'no_process' });
    });

    // --- board recovery: unarchive ---

    it('archive→unarchive round-trip restores the captured prior status', async () => {
        const { processId } = await makeProcess('RoundTrip', 'PENDING_PAYMENT');
        asBoard(boardId);
        await ARCHIVE(req({ processId }) as never);
        const archived = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
        expect(archived?.status).toBe('ARCHIVED');
        // The archive write captured the collapsed phase on the row itself.
        expect(archived?.archivedFromStatus).toBe('PENDING_PAYMENT');
        await new Promise((r) => setTimeout(r, 5)); // ensure stageEnteredAt strictly advances

        const res = await UNARCHIVE(unarchiveReq({ processId }) as never);
        expect(res.status).toBe(200);
        expect((await res.json()).outcome).toEqual({ status: 'PENDING_PAYMENT' });

        const after = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
        expect(after?.status).toBe('PENDING_PAYMENT');
        expect(after?.archivedFromStatus).toBeNull();
        expect(after!.stageEnteredAt!.getTime()).toBeGreaterThan(archived!.stageEnteredAt!.getTime());

        const audit = await prisma.auditLog.findFirst({ where: { tableName: 'OrgMembershipProcess', affectedEntityId: processId }, orderBy: { id: 'desc' } });
        expect(audit?.actorId).toBe(boardId);
        expect(audit?.oldData).toMatchObject({ status: 'ARCHIVED' });
        expect(audit?.newData).toMatchObject({ status: 'PENDING_PAYMENT', unarchived: true });
    });

    it('reopens a renewal closed from the legacy RENEWAL_PENDING_BG', async () => {
        // Archived rows may hold RENEWAL_PENDING_BG in archivedFromStatus; nothing closes
        // into it.
        const hh = await prisma.household.create({ data: { name: `LegacyRenewal ${TAG}` } });
        const m = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: hh.id, status: 'ACTIVE' } });
        const p = await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: m.id, kind: 'RENEWAL', membershipYear: TEST_MEMBERSHIP_YEAR, ...applicationTracks('RENEWAL', 'ARCHIVED'), archivedFromStatus: 'RENEWAL_PENDING_BG' } });
        asBoard(boardId);

        const res = await UNARCHIVE(unarchiveReq({ processId: p.id }) as never);
        expect(res.status).toBe(200);

        const after = await prisma.orgMembershipProcess.findUnique({ where: { id: p.id } });
        expect({ status: after?.status, from: after?.archivedFromStatus }).toEqual({ status: 'RENEWAL_PENDING_BG', from: null });
    });

    it('reopens a row closed from BLOCKED under the old rule as BLOCKED', async () => {
        const { processId } = await makeProcess('LegacyBlocked', 'BLOCKED');
        await fixtureClient.orgMembershipProcess.update({ where: { id: processId }, data: { ...applicationTracks('INITIAL', 'ARCHIVED'), archivedFromStatus: 'BLOCKED' } });
        asBoard(boardId);
        expect((await UNARCHIVE(unarchiveReq({ processId }) as never)).status).toBe(200);
        expect((await prisma.orgMembershipProcess.findUnique({ where: { id: processId } }))?.status).toBe('BLOCKED');
    });

    it('reopen re-runs the external advance when the gate was met while closed', async () => {
        const { processId, householdId } = await makeProcess('Advance', 'PENDING_EXTERNAL_ACTION');
        asBoard(boardId);
        await ARCHIVE(req({ processId }) as never);
        const lead = await fixtureClient.person.create({ data: { name: `Advance Lead ${TAG}`, householdId, isHouseholdLead: true } });
        await fixtureClient.orgMembershipProcess.create({ data: { kind: 'PERSON_BG', ...applicationTracks('PERSON_BG', 'PENDING_BG_REVIEW'), subjectPersonId: lead.id, requestedForHouseholdId: householdId, bgConsentAt: new Date() } });
        await prisma.orgMembershipProcess.update({ where: { id: processId }, data: { contractSignedAt: new Date() } });

        const res = await UNARCHIVE(unarchiveReq({ processId }) as never);
        expect(res.status).toBe(200);
        expect((await res.json()).outcome.status).toBe('PENDING_PAYMENT');
        expect((await prisma.orgMembershipProcess.findUnique({ where: { id: processId } }))?.status).toBe('PENDING_PAYMENT');
    });

    it('refuses to reopen when the household is now DENIED (409, says why)', async () => {
        const { processId, membershipId } = await makeProcess('Denied', 'INTAKE');
        asBoard(boardId);
        await ARCHIVE(req({ processId }) as never);
        await fixtureClient.orgMembership.update({ where: { id: membershipId }, data: { status: 'DENIED' } });

        const res = await UNARCHIVE(unarchiveReq({ processId }) as never);
        expect(res.status).toBe(409);
        expect((await res.json()).error).toMatch(/denied/i);
        expect((await prisma.orgMembershipProcess.findUnique({ where: { id: processId } }))?.status).toBe('ARCHIVED');
    });

    it('refuses to reopen a joining application once the household is ACTIVE (409, says why)', async () => {
        const { processId, membershipId } = await makeProcess('NowActive', 'INTAKE');
        asBoard(boardId);
        await ARCHIVE(req({ processId }) as never);
        await fixtureClient.orgMembership.update({ where: { id: membershipId }, data: { status: 'ACTIVE' } });

        const res = await UNARCHIVE(unarchiveReq({ processId }) as never);
        expect(res.status).toBe(409);
        expect((await res.json()).error).toMatch(/already an active Treehouse Member/i);
        expect((await prisma.orgMembershipProcess.findUnique({ where: { id: processId } }))?.status).toBe('ARCHIVED');
    });

    it('refuses to reopen while the household has a BLOCKED application (409)', async () => {
        const { processId, membershipId } = await makeProcess('BlockedSibling', 'INTAKE');
        asBoard(boardId);
        await ARCHIVE(req({ processId }) as never);
        await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: membershipId, kind: 'RENEWAL', membershipYear: TEST_MEMBERSHIP_YEAR, ...applicationTracks('RENEWAL', 'BLOCKED') } });

        const res = await UNARCHIVE(unarchiveReq({ processId }) as never);
        expect(res.status).toBe(409);
        expect((await res.json()).error).toMatch(/already open/i);
    });

    it("reopens a re-sign while another household's is open, and refuses while its own household's is", async () => {
        const makeMember = async (label: string) => {
            const hh = await prisma.household.create({ data: { name: `${label} ${TAG}` } });
            return fixtureClient.orgMembership.create({ data: { memberSince: new Date('2026-01-01'), householdId: hh.id, status: 'ACTIVE' } });
        };
        const openResign = (orgMembershipId: number) =>
            fixtureClient.orgMembershipProcess.create({
                data: { orgMembershipId, kind: 'MEMBERSHIP_RESIGN', membershipYear: TEST_MEMBERSHIP_YEAR, ...applicationTracks('MEMBERSHIP_RESIGN', 'PENDING_EXTERNAL_ACTION') },
            });
        const own = await makeMember('Resign-own');
        const other = await makeMember('Resign-other');
        const { id: processId } = await openResign(own.id);
        asBoard(boardId);
        expect((await ARCHIVE(req({ processId }) as never)).status).toBe(200);
        await openResign(other.id);

        expect((await UNARCHIVE(unarchiveReq({ processId }) as never)).status).toBe(200);
        expect((await prisma.orgMembershipProcess.findUnique({ where: { id: processId } }))?.status).toBe('PENDING_EXTERNAL_ACTION');

        expect((await ARCHIVE(req({ processId }) as never)).status).toBe(200);
        const sibling = await openResign(own.id);
        const res = await UNARCHIVE(unarchiveReq({ processId }) as never);
        expect(res.status).toBe(409);
        expect((await res.json()).error).toContain(`Another application (#${sibling.id}) is already open`);
        expect((await prisma.orgMembershipProcess.findUnique({ where: { id: processId } }))?.status).toBe('ARCHIVED');
    });

    it('refuses to unarchive a non-archived process (409 wrong_phase)', async () => {
        const { processId } = await makeProcess('NotArchived', 'PENDING_PAYMENT');
        asBoard(boardId);
        const res = await UNARCHIVE(unarchiveReq({ processId }) as never);
        expect(res.status).toBe(409);
        expect((await res.json()).code).toBe('wrong_phase');
    });

    it('refuses to unarchive when a second in-flight process of the same kind now exists (409 wrong_phase)', async () => {
        const hh = await prisma.household.create({ data: { name: `Conflict ${TAG}` } });
        const m = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: hh.id, status: 'NONE' } });
        const p1 = await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: m.id, kind: 'INITIAL', membershipYear: TEST_MEMBERSHIP_YEAR, ...applicationTracks('INITIAL', 'PENDING_PAYMENT'), contractSignedAt: new Date() } });
        asBoard(boardId);
        await ARCHIVE(req({ processId: p1.id }) as never);

        // A second in-flight INITIAL process opens for the same membership while p1 sits archived.
        await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: m.id, kind: 'INITIAL', membershipYear: TEST_MEMBERSHIP_YEAR, ...applicationTracks('INITIAL', 'INTAKE') } });

        const res = await UNARCHIVE(unarchiveReq({ processId: p1.id }) as never);
        expect(res.status).toBe(409);
        expect((await res.json()).code).toBe('wrong_phase');

        // p1 remains ARCHIVED — the failed transaction rolled back.
        const after = await prisma.orgMembershipProcess.findUnique({ where: { id: p1.id } });
        expect(after?.status).toBe('ARCHIVED');
    });

    it('refuses to unarchive when no pre-archive status was captured (409 wrong_phase)', async () => {
        const { processId } = await makeProcess('NoPreImage', 'PENDING_PAYMENT');
        // Hand-set to ARCHIVED without going through archiveApplication — archivedFromStatus stays null.
        await fixtureClient.orgMembershipProcess.update({ where: { id: processId }, data: applicationTracks('INITIAL', 'ARCHIVED') });
        asBoard(boardId);
        const res = await UNARCHIVE(unarchiveReq({ processId }) as never);
        expect(res.status).toBe(409);
        expect((await res.json()).code).toBe('wrong_phase');
    });

    it('GET ?archived=1 returns only ARCHIVED rows; default GET excludes them', async () => {
        const { processId: liveId } = await makeProcess('LiveForArchivedList', 'PENDING_PAYMENT');
        const { processId: archivedId } = await makeProcess('ArchivedForList', 'PENDING_PAYMENT');
        asBoard(boardId);
        await ARCHIVE(req({ processId: archivedId }) as never);

        const defaultRes = await ADMIN_LIST(listReq() as never);
        const defaultIds = (await defaultRes.json()).processes.map((p: { id: number }) => p.id);
        expect(defaultIds).toContain(liveId);
        expect(defaultIds).not.toContain(archivedId);

        const archivedRes = await ADMIN_LIST(archivedListReq() as never);
        const archivedBody = await archivedRes.json();
        expect(archivedBody.processes.map((p: { id: number }) => p.id)).toContain(archivedId);
        expect(archivedBody.processes.every((p: { status: string }) => p.status === 'ARCHIVED')).toBe(true);
    });

    it('the Applications badge counts the rows the default list shows, leaving out a closed application', async () => {
        const { processId } = await makeProcess('ClosedForBadge', 'PENDING_PAYMENT');
        await makeProcess('OpenForBadge', 'PENDING_PAYMENT');
        asBoard(boardId);
        await ARCHIVE(req({ processId }) as never);

        const listed = (await (await ADMIN_LIST(listReq() as never)).json()).processes;
        const counts = await todoCounts({ id: boardId, isBoardMember: true } as AuthenticatedUser);
        expect(counts.admin?.applicationsTotal).toBe(listed.length);
    });

    it('the red Applications count takes rows missing a signature, and a cleared check only for check reviewers', async () => {
        const board = { id: boardId, isBoardMember: true } as AuthenticatedUser;
        const sysadmin = { id: boardId, isSysadmin: true } as AuthenticatedUser;
        const incomplete = async (u: AuthenticatedUser) => (await todoCounts(u)).admin?.applicationsIncomplete ?? 0;
        const [boardBefore, sysadminBefore] = [await incomplete(board), await incomplete(sysadmin)];

        await makeProcess('IntakeNotRed', 'INTAKE');
        await makeProcess('RenewalNotRed', 'PENDING_RENEWAL', { kind: 'RENEWAL' });
        await makeProcess('BlockedNotRed', 'BLOCKED');
        await makeProcess('UnsignedRed', 'PENDING_EXTERNAL_ACTION');
        const { processId: unclearedId } = await makeProcess('SignedUnclearedRedForReviewers', 'PENDING_PAYMENT');
        await prisma.orgMembershipProcess.update({ where: { id: unclearedId }, data: { contractSignedAt: new Date() } });
        const { processId: doneId } = await makeProcess('SignedClearedNotRed', 'PENDING_PAYMENT');
        await prisma.orgMembershipProcess.update({ where: { id: doneId }, data: { contractSignedAt: new Date(), bgClearedAt: new Date() } });

        expect(await incomplete(board)).toBe(boardBefore + 2);
        expect(await incomplete(sysadmin)).toBe(sysadminBefore + 1);
    });

    // --- record refund (lib; the route lands with its registry entry) ---

    it('record refund: PENDING_BG_CLEARANCE → PENDING_PAYMENT, clears paidAt, keeps the order id and the check', async () => {
        const { processId } = await makeProcess('RefundClearance', 'PENDING_BG_CLEARANCE', { paidAt: new Date() });
        await prisma.orgMembershipProcess.update({ where: { id: processId }, data: { shopifyOrderId: 'ord-1', bgConsentAt: new Date() } });

        expect(await recordRefund(processId, boardId, 'Refunded in Shopify')).toEqual({ status: 'PENDING_PAYMENT' });
        const after = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
        expect({ status: after?.status, paidAt: after?.paidAt, order: after?.shopifyOrderId, consent: !!after?.bgConsentAt })
            .toEqual({ status: 'PENDING_PAYMENT', paidAt: null, order: 'ord-1', consent: true });
        const audit = await prisma.auditLog.findFirst({ where: { tableName: 'OrgMembershipProcess', affectedEntityId: processId }, orderBy: { id: 'desc' } });
        expect(audit?.newData).toMatchObject({ refundRecorded: true, reason: 'Refunded in Shopify' });

        // Now unpaid, so the board can close it.
        asBoard(boardId);
        expect((await ARCHIVE(req({ processId }) as never)).status).toBe(200);
    });

    it('after a recorded refund, a new payment from the family matches normally', async () => {
        const { processId } = await makeProcess('RefundRepay', 'PENDING_BG_CLEARANCE', { paidAt: new Date() });
        await prisma.orgMembershipProcess.update({ where: { id: processId }, data: { shopifyOrderId: 'ord-old', contractSignedAt: new Date() } });
        await recordRefund(processId, boardId, 'Refunded in Shopify');

        await activateByProcessId(processId, 'ord-new', { appliesToYear: 2026 });
        const after = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
        expect({ status: after?.status, paid: !!after?.paidAt, order: after?.shopifyOrderId })
            .toEqual({ status: 'PENDING_BG_CLEARANCE', paid: true, order: 'ord-new' });
    });

    it('an unsigned application refunded from clearance and paid again waits, unsigned, at the agreement step', async () => {
        const { processId, membershipId } = await makeProcess('RefundRepayUnsigned', 'PENDING_BG_CLEARANCE', { paidAt: new Date() });
        await prisma.orgMembershipProcess.update({ where: { id: processId }, data: { shopifyOrderId: 'ord-old-u', bgClearedAt: new Date() } });
        await recordRefund(processId, boardId, 'Refunded in Shopify');

        expect(await activateByProcessId(processId, 'ord-new-u', { appliesToYear: 2026 })).toMatchObject({ outcome: 'held' });
        const after = await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: processId } });
        expect({ status: after.status, paid: !!after.paidAt, signed: !!after.contractSignedAt })
            .toEqual({ status: 'PENDING_EXTERNAL_ACTION', paid: true, signed: false });
        expect((await prisma.orgMembership.findUniqueOrThrow({ where: { id: membershipId } })).status).toBe('NONE');
        const audit = await prisma.auditLog.findFirst({ where: { tableName: 'OrgMembershipProcess', affectedEntityId: processId }, orderBy: { id: 'desc' } });
        expect(audit?.newData).toMatchObject({ status: 'PENDING_EXTERNAL_ACTION', paid: true, contractSigned: false });
    });

    it('record refund: a paid BLOCKED application loses paidAt but stays BLOCKED', async () => {
        const { processId } = await makeProcess('RefundBlocked', 'BLOCKED', { paidAt: new Date() });
        expect(await recordRefund(processId, boardId, 'Refunded')).toEqual({ status: 'BLOCKED' });
        const after = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
        expect({ status: after?.status, paidAt: after?.paidAt }).toEqual({ status: 'BLOCKED', paidAt: null });
    });

    it('the red refund-owed count takes paid, unrefunded applications of denied households, board and sysadmin only', async () => {
        const board = { id: boardId, isBoardMember: true } as AuthenticatedUser;
        const owed = async (u: AuthenticatedUser) => (await todoCounts(u)).admin?.applicationsAwaitingRefund ?? 0;
        const before = await owed(board);

        const { processId: owedId } = await makeProcess('DeniedPaidOwed', 'PENDING_BG_CLEARANCE', { paidAt: new Date(), membershipStatus: 'DENIED' });
        const { processId: refundedId } = await makeProcess('DeniedPaidRefunded', 'BLOCKED', { paidAt: new Date(), membershipStatus: 'DENIED' });
        await recordRefund(refundedId, boardId, 'Refunded in Shopify');
        await makeProcess('BlockedPaidNotDenied', 'BLOCKED', { paidAt: new Date() });
        await makeProcess('DeniedUnpaid', 'PENDING_PAYMENT', { membershipStatus: 'DENIED' });

        expect(await owed(board)).toBe(before + 1);
        expect(await owed({ id: boardId, isSysadmin: true } as AuthenticatedUser)).toBe(before + 1);
        expect((await todoCounts({ id: boardId } as AuthenticatedUser)).admin).toBeUndefined();

        await recordRefund(owedId, boardId, 'Refunded in Shopify');
        expect(await owed(board)).toBe(before);
    });

    it('record refund refuses unpaid, ACTIVE, and own-household applications', async () => {
        const unpaid = await makeProcess('RefundUnpaid', 'PENDING_BG_CLEARANCE');
        await expect(recordRefund(unpaid.processId, boardId, 'x')).rejects.toMatchObject({ code: 'wrong_phase' });

        const active = await makeProcess('RefundActive', 'ACTIVE', { paidAt: new Date() });
        await expect(recordRefund(active.processId, boardId, 'x')).rejects.toMatchObject({ code: 'wrong_phase' });

        const own = await makeProcess('RefundOwn', 'PENDING_BG_CLEARANCE', { paidAt: new Date() });
        await fixtureClient.person.create({ data: { name: 'own lead', isHouseholdLead: true, householdId: own.householdId } });
        const selfBoard = await fixtureClient.person.create({ data: { name: 'self board', isBoardMember: true, householdId: own.householdId } });
        await expect(recordRefund(own.processId, selfBoard.id, 'x')).rejects.toMatchObject({ code: 'same_household_applicant' });
        expect((await prisma.orgMembershipProcess.findUnique({ where: { id: own.processId } }))?.paidAt).not.toBeNull();
    });

    // --- Board exits: each open household application ends by Board action alone ---

    it('closes an unpaid legacy RENEWAL_PENDING_BG renewal', async () => {
        const { processId } = await makeProcess('ExitUnpaidLegacy', 'RENEWAL_PENDING_BG', { kind: 'RENEWAL' });
        asBoard(boardId);
        expect((await ARCHIVE(req({ processId }) as never)).status).toBe(200);
        const after = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
        expect([after?.status, after?.archivedFromStatus]).toEqual(['ARCHIVED', 'RENEWAL_PENDING_BG']);
    });

    it.each([
        ['INITIAL', 'PENDING_BG_REVIEW'],
        ['RENEWAL', 'RENEWAL_PENDING_BG'],
        ['RENEWAL', 'PENDING_EXTERNAL_ACTION'],
        ['RENEWAL', 'PENDING_PAYMENT'],
    ] as const)('a paid %s application at %s: the refund keeps its step and check, then it closes', async (kind, status) => {
        const { processId } = await makeProcess(`ExitPaid-${kind}-${status}`, status, { kind, paidAt: new Date() });
        await prisma.orgMembershipProcess.update({ where: { id: processId }, data: { bgConsentAt: new Date(), shopifyOrderId: `ord-${processId}` } });

        expect(await recordRefund(processId, boardId, 'Refunded in Shopify')).toEqual({ status });
        const refunded = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
        expect({ status: refunded?.status, paidAt: refunded?.paidAt, consent: !!refunded?.bgConsentAt, order: refunded?.shopifyOrderId })
            .toEqual({ status, paidAt: null, consent: true, order: `ord-${processId}` });

        asBoard(boardId);
        expect((await ARCHIVE(req({ processId }) as never)).status).toBe(200);
        expect((await prisma.orgMembershipProcess.findUnique({ where: { id: processId } }))?.status).toBe('ARCHIVED');
    });

    it.each([
        ['INITIAL', 'PENDING_BG_REVIEW'],
        ['RENEWAL', 'RENEWAL_PENDING_BG'],
        ['RENEWAL', 'PENDING_EXTERNAL_ACTION'],
        ['RENEWAL', 'PENDING_PAYMENT'],
        ['INITIAL', 'PENDING_BG_CLEARANCE'],
    ] as const)('never closes a paid %s application at %s before its refund is recorded', async (kind, status) => {
        const { processId } = await makeProcess(`NoClosePaid-${kind}-${status}`, status, { kind, paidAt: new Date() });
        asBoard(boardId);
        const res = await ARCHIVE(req({ processId }) as never);
        expect(res.status).toBe(409);
        expect((await res.json()).error).toContain('record the refund first');
        const after = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
        expect({ status: after?.status, paid: !!after?.paidAt }).toEqual({ status, paid: true });
    });
});
