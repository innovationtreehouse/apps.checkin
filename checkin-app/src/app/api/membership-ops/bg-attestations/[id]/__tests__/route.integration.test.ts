/**
 * @jest-environment node
 *
 * Integration tests for DELETE /api/membership-ops/bg-attestations/[id] —
 * the Board-only cleanup path for a BackgroundCheckAttestation the
 * participant-merge route refuses to carry forward.
 * Real Postgres, INTEGRATION_DB=1.
 *
 * 401/403 (incl. a sysadmin off the Board) live in authzRoleRejection.integration.test.ts,
 * the shared table for role-gated routes. This file covers the route's own
 * behavior: 400 without a reason, 404 on a missing/unknown id, success
 * (row gone + an audit row carrying the reason and the deleted row's
 * fields), and the end-to-end case this endpoint exists for — unblocking a
 * merge the collision check refused.
 */
import { DELETE } from '../route';
import { POST as MERGE_POST } from '@/app/api/membership-ops/people/merge/route';
import prisma from '@/lib/prisma';
import { getServerSession } from 'next-auth/next';
import { expectAuditRow, auditJson } from '@/test-helpers/expectAuditRow';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { deleteMembershipsWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';
import { applicationTracks } from '@/test-helpers/applicationTracks';
import { householdWithLead } from '@/test-helpers/householdLead';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/email', () => ({ runPaced: (tasks: Array<() => Promise<unknown>>) => Promise.all(tasks.map((t) => t())), sendEmail: jest.fn().mockResolvedValue(true) }));

const TAG = 'bg-attestation-remove-test';

function asBoard(id: number) {
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id, isBoardMember: true } });
}

function delReq(id: number | string, body?: unknown) {
    return new Request(`http://localhost/api/membership-ops/bg-attestations/${id}`, {
        method: 'DELETE',
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }) as never;
}
function ctx(id: number | string) {
    return { params: Promise.resolve({ id: String(id) }) } as never;
}

describe('DELETE /api/membership-ops/bg-attestations/[id]', () => {
    let householdId: number;
    let reviewerId: number;
    let boardId: number;
    let processId: number;
    let attestationId: number;
    // Ids an individual test creates beyond the base fixture, swept generically
    // in afterEach (RESTRICT-FK children before their Person rows).
    let extraPersonIds: number[];
    let extraHouseholdIds: number[];

    beforeEach(async () => {
        extraPersonIds = [];
        extraHouseholdIds = [];

        householdId = await householdWithLead(fixtureClient, { name: `HH ${TAG}` });
        reviewerId = (await fixtureClient.person.create({ data: { name: `Reviewer ${TAG}`, householdId } })).id;
        boardId = (await fixtureClient.person.create({ data: { name: `Board ${TAG}`, isBoardMember: true, householdId } })).id;
        // Requested for a household of its own, so neither the reviewer nor the Board shares it.
        const requestedFor = await prisma.household.create({ data: { name: `Requesting HH ${TAG}` } });
        extraHouseholdIds.push(requestedFor.id);
        processId = (await fixtureClient.orgMembershipProcess.create({ data: { kind: 'PERSON_BG', ...applicationTracks('PERSON_BG', 'PENDING_BG_REVIEW'), requestedForHouseholdId: requestedFor.id } })).id;
        attestationId = (await prisma.backgroundCheckAttestation.create({
            data: { processId, reviewerId, result: 'APPROVE', note: 'looked fine' },
        })).id;
        asBoard(boardId);
    });

    afterEach(async () => {
        const personIds = [reviewerId, boardId, ...extraPersonIds];
        await prisma.backgroundCheckAttestation.deleteMany({ where: { OR: [{ processId }, { reviewerId: { in: personIds } }] } });
        await prisma.auditLog.deleteMany({ where: { OR: [{ affectedEntityId: attestationId, tableName: 'BackgroundCheckAttestation' }, { actorId: { in: personIds } }] } });
        await deleteProcessesWithDependents(fixtureClient, { where: { id: processId } });
        // A case here runs a real merge, which archives it. PersonMerge.toId is
        // RESTRICT, so the archive row goes before its survivor.
        await prisma.personMerge.deleteMany({ where: { OR: [{ toId: { in: personIds } }, { fromId: { in: personIds } }] } });
        await prisma.person.deleteMany({ where: { householdId: { in: [householdId, ...extraHouseholdIds] } } });
        await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: [householdId, ...extraHouseholdIds] } });
        await prisma.household.deleteMany({ where: { id: { in: [householdId, ...extraHouseholdIds] } } });
    });

    it('400s without a reason, and leaves the row in place', async () => {
        const res = await DELETE(delReq(attestationId, {}), ctx(attestationId));
        expect(res.status).toBe(400);
        expect(await prisma.backgroundCheckAttestation.findUnique({ where: { id: attestationId } })).not.toBeNull();
    });

    it('400s on a non-numeric id', async () => {
        const res = await DELETE(delReq('abc', { reason: 'typo id' }), ctx('abc'));
        expect(res.status).toBe(400);
    });

    it('404s for an id with no matching row', async () => {
        const res = await DELETE(delReq(attestationId + 999_000, { reason: 'not real' }), ctx(attestationId + 999_000));
        expect(res.status).toBe(404);
    });

    it('deletes the row and writes an audit row carrying the reason', async () => {
        const res = await DELETE(delReq(attestationId, { reason: 'duplicate identity — reviewed under two accounts' }), ctx(attestationId));
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({});

        expect(await prisma.backgroundCheckAttestation.findUnique({ where: { id: attestationId } })).toBeNull();

        const audit = await expectAuditRow(prisma, {
            action: 'DELETE',
            tableName: 'BackgroundCheckAttestation',
            affectedEntityId: attestationId,
            secondaryAffectedEntity: processId,
        });
        expect(audit.actorId).toBe(boardId);
        expect(auditJson(audit.newData)).toEqual({ reason: 'duplicate identity — reviewed under two accounts' });
        expect(auditJson(audit.oldData)).toMatchObject({ processId, reviewerId, result: 'APPROVE', note: 'looked fine' });
    });

    it('leaves a clearance the removed approval helped make in place', async () => {
        const clearedOn = new Date('2026-06-01T00:00:00.000Z');
        const subject = await fixtureClient.person.create({ data: { name: `Subject ${TAG}`, isHouseholdLead: true, householdId: extraHouseholdIds[0], lastBackgroundCheck: clearedOn } });
        extraPersonIds.push(subject.id);
        await fixtureClient.orgMembershipProcess.update({
            where: { id: processId },
            data: { subjectPersonId: subject.id, ...applicationTracks('PERSON_BG', 'ACTIVE', { at: clearedOn }) },
        });

        const res = await DELETE(delReq(attestationId, { reason: 'duplicate identity' }), ctx(attestationId));

        expect(res.status).toBe(200);
        expect(await prisma.backgroundCheckAttestation.findUnique({ where: { id: attestationId } })).toBeNull();
        expect(await prisma.orgMembershipProcess.findUnique({ where: { id: processId } })).toMatchObject({ status: 'ACTIVE', bgClearedAt: clearedOn });
        expect(await prisma.person.findUnique({ where: { id: subject.id } })).toMatchObject({ lastBackgroundCheck: clearedOn });
    });

    it("refuses removing a rejection of someone in the caller's own household, and removes nothing", async () => {
        await prisma.backgroundCheckAttestation.update({ where: { id: attestationId }, data: { result: 'REJECT', subjectPersonId: reviewerId } });
        const res = await DELETE(delReq(attestationId, { reason: 'duplicate identity' }), ctx(attestationId));
        expect(res.status).toBe(403);
        expect(await prisma.backgroundCheckAttestation.findUnique({ where: { id: attestationId } })).not.toBeNull();
    });

    it.each([
        ['gives back the check date two rejections ended when one of them is removed', 'BLOCKED', new Date('2026-06-01T00:00:00.000Z')],
        ['leaves an ended check date ended when the review is closed', 'ARCHIVED', null],
    ] as const)('%s', async (_what, status, dateAfter) => {
        const subject = await fixtureClient.person.create({ data: { name: `Subject ${TAG}`, isHouseholdLead: true, householdId: extraHouseholdIds[0], lastBackgroundCheck: null } });
        extraPersonIds.push(subject.id);
        await fixtureClient.orgMembershipProcess.update({ where: { id: processId }, data: { subjectPersonId: subject.id, ...applicationTracks('PERSON_BG', status) } });
        await prisma.backgroundCheckAttestation.update({ where: { id: attestationId }, data: { result: 'REJECT', subjectPersonId: subject.id } });
        await prisma.backgroundCheckAttestation.create({ data: { processId, reviewerId: boardId, result: 'REJECT', subjectPersonId: subject.id } });
        await prisma.auditLog.create({ data: { actorId: boardId, action: 'EDIT', tableName: 'OrgMembershipProcess', affectedEntityId: processId, oldData: { lastBackgroundCheck: '2026-06-01' }, newData: { lastBackgroundCheck: null, action: 'second rejection' } } });

        const res = await DELETE(delReq(attestationId, { reason: 'duplicate identity' }), ctx(attestationId));

        expect(res.status).toBe(200);
        expect(await prisma.person.findUnique({ where: { id: subject.id } })).toMatchObject({ lastBackgroundCheck: dateAfter });
        expect(await prisma.orgMembershipProcess.findUnique({ where: { id: processId } })).toMatchObject({ status });
    });

    // The scenario this endpoint exists for: the merge route
    // refuses when both merge subjects attested the same background check, and
    // deleting one of the two duplicate rows is what turns the refusal into a
    // mergeable state.
    it('unblocks a merge the bgAttestation collision check refused', async () => {
        const otherReviewerId = (await fixtureClient.person.create({ data: { name: `Other Reviewer ${TAG}`, householdId } })).id;
        const actorHh = (await prisma.household.create({ data: { name: `Actor HH ${TAG}` } })).id;
        const actorId = (await fixtureClient.person.create({ data: { name: `Merge Actor ${TAG}`, isBoardMember: true, isHouseholdLead: true, householdId: actorHh } })).id;
        extraPersonIds.push(otherReviewerId, actorId);
        extraHouseholdIds.push(actorHh);

        // Both hold an attestation on the SAME process — the collision.
        const dupeAttestationId = (await prisma.backgroundCheckAttestation.create({
            data: { processId, reviewerId: otherReviewerId, result: 'APPROVE' },
        })).id;

        const mergeReq = () => new Request('http://localhost/api/membership-ops/people/merge', {
            method: 'POST',
            body: JSON.stringify({ keepId: reviewerId, mergeId: otherReviewerId, fieldChoices: { name: 'keep' } }),
        }) as never;

        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: actorId, isBoardMember: true } });
        const refused = await MERGE_POST(mergeReq());
        expect(refused.status).toBe(409);
        const refusedBody = await refused.json();
        expect((refusedBody.collisions as { type: string }[]).map((c) => c.type)).toContain('bgAttestation');

        asBoard(boardId);
        const cleanup = await DELETE(delReq(dupeAttestationId, { reason: 'duplicate identity, confirmed by board' }), ctx(dupeAttestationId));
        expect(cleanup.status).toBe(200);

        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: actorId, isBoardMember: true } });
        const retried = await MERGE_POST(mergeReq());
        expect(retried.status).toBe(200);
    });
});
