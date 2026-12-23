/**
 * @jest-environment node
 */
/**
 * A refused self-grant on the review path leaves a SelfGrantRefusal audit row
 * behind, including when the refusal is raised inside a transaction that rolls back.
 */

import type { Prisma } from '@/generated/prisma/client';
import { attest, boardResetReview, clearBackgroundCheck, reviewTransaction, SelfGrantRefusedError } from '@/lib/membership/review';
import { awaitingBgReview } from '@/lib/membership/lifecycle';
import { SELF_GRANT_REFUSAL_TABLE } from '@/lib/membership/selfGrantGuard';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { roleRows } from '@/lib/dev/fixtureRoles';
import { deleteMembershipsWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';
import { applicationTracks } from '@/test-helpers/applicationTracks';
import { householdWithLead } from '@/test-helpers/householdLead';

jest.mock('@/lib/email', () => ({
    sendEmail: jest.fn().mockResolvedValue(true),
    runPaced: (tasks: Array<() => Promise<unknown>>) => Promise.all(tasks.map((t) => t())),
}));

const TAG = 'self-grant-refusal-audit-test';

async function wipe() {
    const hhs = await prisma.household.findMany({ where: { name: { contains: TAG } }, select: { id: true } });
    const ids = hhs.map((h) => h.id);
    if (!ids.length) return;
    const people = await prisma.person.findMany({ where: { householdId: { in: ids } }, select: { id: true } });
    await prisma.auditLog.deleteMany({ where: { actorId: { in: people.map((p) => p.id) } } });
    const processes = { OR: [{ orgMembership: { householdId: { in: ids } } }, { requestedForHouseholdId: { in: ids } }] };
    await prisma.backgroundCheckAttestation.deleteMany({ where: { process: processes } });
    await deleteProcessesWithDependents(fixtureClient, { where: processes });
    await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: ids } });
    await prisma.person.deleteMany({ where: { householdId: { in: ids } } });
    await prisma.household.deleteMany({ where: { id: { in: ids } } });
}

/** A household whose lead is also a reviewer, and the check review its consent opened, at `status`, naming `named` or nobody. */
async function makeOwnHouseholdReview(status: 'PENDING_BG_REVIEW' | 'BLOCKED', named = false) {
    const hh = await prisma.household.create({ data: { name: `Applicant ${TAG}` } });
    const lead = await fixtureClient.person.create({ data: { name: `Lead ${TAG}`, householdId: hh.id, isHouseholdLead: true, isBackgroundCheckReviewer: true, roles: roleRows({ isBackgroundCheckReviewer: true }) } });
    const other = await fixtureClient.person.create({ data: { name: `Other lead ${TAG}`, householdId: hh.id, isHouseholdLead: true } });
    await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: hh.id, status: 'NONE' } });
    const proc = await fixtureClient.orgMembershipProcess.create({
        data: { kind: 'PERSON_BG', requestedForHouseholdId: hh.id, subjectPersonId: named ? other.id : null, ...applicationTracks('PERSON_BG', status), bgConsentAt: new Date() },
    });
    return { processId: proc.id, leadId: lead.id, otherId: other.id, householdId: hh.id };
}

/** Subjects of the actor's refusals for this attempt: an earlier suite's row can carry an actor id that minting has since reissued. */
const refusalSubjects = async (actorId: number, attemptedField: string, attemptedValue: Prisma.InputJsonValue) => {
    const rows = await prisma.auditLog.findMany({
        where: { actorId, tableName: SELF_GRANT_REFUSAL_TABLE, newData: { path: ['attempted', attemptedField], equals: attemptedValue } },
    });
    return rows.map((r) => r.affectedEntityId);
};

describe('self-grant refusal audit rows', () => {
    beforeEach(wipe);
    afterAll(async () => {
        await wipe();
        await prisma.$disconnect();
    });

    it('keeps the row when clearance refuses inside its transaction', async () => {
        const { processId, leadId, otherId } = await makeOwnHouseholdReview('PENDING_BG_REVIEW', true);

        await expect(reviewTransaction((tx) => clearBackgroundCheck(tx, processId, leadId, awaitingBgReview))).rejects.toBeInstanceOf(SelfGrantRefusedError);

        const refused = await prisma.auditLog.findMany({ where: { actorId: leadId, tableName: SELF_GRANT_REFUSAL_TABLE } });
        expect(refused.map((r) => r.affectedEntityId)).toEqual([otherId]);
        expect((await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: processId } })).bgClearedAt).toBeNull();
        expect((await prisma.person.findUniqueOrThrow({ where: { id: otherId } })).lastBackgroundCheck).toBeNull();
    });

    it('records a refused attestation on the reviewer\'s own household', async () => {
        const { processId, leadId, householdId } = await makeOwnHouseholdReview('PENDING_BG_REVIEW');

        await expect(attest(leadId, processId, { result: 'APPROVE', subjectPersonIds: [leadId] })).rejects.toMatchObject({ code: 'same_household_applicant' });

        expect(await refusalSubjects(leadId, 'attestation', 'APPROVE')).toEqual([householdId]);
        expect(await prisma.backgroundCheckAttestation.count({ where: { processId } })).toBe(0);
    });

    it('records a refused board reset on the actor\'s own household', async () => {
        const { processId, leadId, householdId } = await makeOwnHouseholdReview('BLOCKED');

        await expect(boardResetReview(processId, leadId, { reason: 'x' })).rejects.toMatchObject({ code: 'same_household_applicant' });

        expect(await refusalSubjects(leadId, 'override', 'reset')).toEqual([householdId]);
    });

    it('refuses a board reset when the actor joins the household while it waits on the household lock', async () => {
        const { processId, householdId } = await makeOwnHouseholdReview('BLOCKED');
        const boardHouseholdId = await householdWithLead(fixtureClient, { name: `Board ${TAG}` });
        const board = await fixtureClient.person.create({ data: { name: `Board ${TAG}`, householdId: boardHouseholdId, isBoardMember: true, roles: roleRows({ isBoardMember: true }) } });

        // The holder is a move of the board member into the review's household: it holds
        // the household's membership row, as the move route does, until the reset queues on it.
        const holder = fixtureClient.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT id FROM "OrgMembership" WHERE "householdId" = ${householdId} FOR UPDATE`;
            for (let i = 0; ; i++) {
                if (i === 100) throw new Error('The action never queued on the OrgMembership lock.');
                // Postgres caches pg_stat_activity for the transaction unless the snapshot is cleared.
                await tx.$queryRaw`SELECT pg_stat_clear_snapshot()::text`;
                const [{ waiting }] = await tx.$queryRaw<{ waiting: number }[]>`
                    SELECT count(*)::int AS waiting FROM pg_stat_activity
                    WHERE datname = current_database() AND pid <> pg_backend_pid()
                      AND wait_event_type = 'Lock' AND query LIKE '%"OrgMembership"%'`;
                if (waiting > 0) break;
                await new Promise((r) => setTimeout(r, 50));
            }
            await tx.person.update({ where: { id: board.id }, data: { householdId } });
        }, { timeout: 15_000 });
        const reset = boardResetReview(processId, board.id, { reason: 'x' });

        const [, outcome] = await Promise.allSettled([holder, reset]);
        expect(outcome).toMatchObject({ status: 'rejected', reason: { code: 'same_household_applicant' } });
        expect(await refusalSubjects(board.id, 'override', 'reset')).toEqual([householdId]);
        expect((await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: processId } })).status).toBe('BLOCKED');
    });
});
