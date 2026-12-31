/**
 * @jest-environment node
 */
/** Two Board members deny the same household at once: one denial is recorded, and the other is told it is already done. */
import { POST } from '@/app/api/membership-ops/households/route';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { deleteMembershipsWithDependents } from '@/test-helpers/membershipCleanup';
import { getServerSession } from 'next-auth/next';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));

const TAG = 'deny-concurrency-test';

async function wipe() {
    const people = await prisma.person.findMany({ where: { email: { contains: TAG } }, select: { id: true, householdId: true } });
    const ids = people.map((p) => p.id);
    const households = people.map((p) => p.householdId);
    await prisma.emailOutbox.deleteMany({ where: { recipientPersonId: { in: ids } } });
    await prisma.auditLog.deleteMany({ where: { actorId: { in: ids } } });
    await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: households } });
    await prisma.person.deleteMany({ where: { id: { in: ids } } });
    await prisma.household.deleteMany({ where: { id: { in: households } } });
}

beforeAll(wipe);
afterAll(wipe);

it('records one denial and refuses the other as already denied', async () => {
    const lead = (name: string, roles: { isBoardMember?: boolean } = {}) => fixtureClient.person.create({
        data: { email: `${name}-${TAG}@example.com`, name, ...roles, isHouseholdLead: true, household: { create: { name: `${TAG} ${name}` } } },
    });
    const board = [await lead('board-one', { isBoardMember: true }), await lead('board-two', { isBoardMember: true })];
    const { householdId } = await lead('denied');
    const membership = await fixtureClient.orgMembership.create({ data: { memberSince: new Date('2026-01-01'), householdId, status: 'ACTIVE' } });
    for (const { id } of board) (getServerSession as jest.Mock).mockResolvedValueOnce({ user: { id, isBoardMember: true } });

    const answers = await Promise.all(board.map(() => POST(new Request('http://localhost:4000/api/membership-ops/households', {
        method: 'POST',
        body: JSON.stringify({ householdId, deny: true, reason: 'safeguarding' }),
    }))));

    expect(answers.map((res) => res.status).sort()).toEqual([200, 409]);
    expect((await answers.find((res) => res.status === 409)!.json()).error).toBe('This household is already denied.');
    expect((await prisma.orgMembership.findUniqueOrThrow({ where: { id: membership.id } })).status).toBe('DENIED');
    expect(await prisma.auditLog.count({ where: { tableName: 'OrgMembership', affectedEntityId: membership.id } })).toBe(1);
});
