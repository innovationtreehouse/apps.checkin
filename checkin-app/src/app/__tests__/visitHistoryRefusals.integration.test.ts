/**
 * @jest-environment node
 */
/**
 * Visit History refuses to add, correct, remove or restore a visit of the actor, of
 * someone in the actor's household, or of someone in an archived household, and changes
 * nothing. A visit of someone in another live household still changes.
 * Reads and writes as the DML role, so row security hides the archived household.
 */
import { getServerSession } from 'next-auth/next';
import type { NextRequest } from 'next/server';
import type PrismaSingleton from '@/lib/prisma';
import type * as Archived from '@/lib/household/archived';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));

process.env.DATABASE_URL = process.env.DML_DATABASE_URL;

const TAG = `visit-history-refusals-${Date.now()}`;
const HOUR = 3600000;
const arrivedAt = new Date(Date.now() - 3 * HOUR);
const departedAt = new Date(Date.now() - 2 * HOUR);
const movedArrival = new Date(Date.now() - 4 * HOUR);

type Subject = 'actor' | 'housemate' | 'archived' | 'other';
type Action = 'add' | 'correct' | 'remove' | 'restore';
const ACTIONS: Action[] = ['add', 'correct', 'remove', 'restore'];

let prisma: typeof PrismaSingleton;
let withArchivedHouseholds: typeof Archived.withArchivedHouseholds;
let ownHouseholdRefusal: string;
let archivedRefusal: string;
let ids: Record<Subject, number>;
let householdIds: number[];

beforeAll(async () => {
    prisma = (await import('@/lib/prisma')).default;
    const { fixtureClient } = await import('@/lib/dev/fixtureClient');
    ({ withArchivedHouseholds } = await import('@/lib/household/archived'));
    ownHouseholdRefusal = (await import('@/lib/visit/scope')).OWN_HOUSEHOLD_VISIT_REFUSAL;
    archivedRefusal = (await import('@/lib/household/archiveGuard')).ARCHIVED_HOUSEHOLD_REFUSAL;
    const { archiveHousehold } = await import('@/lib/household/archiveAction');

    const lead = (name: string) => fixtureClient.person.create({
        data: { name, email: `${name}-${TAG}@example.com`, isHouseholdLead: true, household: { create: { name: `${name} ${TAG}` } } },
    });
    const actor = await lead('actor');
    const archived = await lead('archived');
    const other = await lead('other');
    const housemate = await fixtureClient.person.create({
        data: { name: 'housemate', email: `housemate-${TAG}@example.com`, householdId: actor.householdId },
    });
    ids = { actor: actor.id, housemate: housemate.id, archived: archived.id, other: other.id };
    householdIds = [actor.householdId, archived.householdId, other.householdId];
    await archiveHousehold(archived.householdId, actor.id);
});

afterEach(async () => {
    const people = { personId: { in: Object.values(ids) } };
    await prisma.presenceEvent.deleteMany({ where: people });
    await prisma.visit.deleteMany({ where: people });
});

afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { actorId: ids.actor } });
    await prisma.person.deleteMany({ where: { id: { in: Object.values(ids) } } });
    await withArchivedHouseholds((tx) => tx.household.deleteMany({ where: { id: { in: householdIds } } }));
});

const request = (path: string, method: string, body: unknown) =>
    new Request(`http://localhost:4000/api/facility/visits${path}`, { method, body: JSON.stringify(body) }) as unknown as NextRequest;

/** Runs the action as `role` on a visit of `personId`, and reads that person's visits before and after. */
async function run(action: Action, personId: number, role: 'isBoardMember' | 'isSysadmin') {
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: ids.actor, [role]: true } });
    const visitId = action === 'add' ? 0 : (await prisma.visit.create({
        data: { personId, arrivedAt, departedAt, ...(action === 'restore' && { deletedAt: new Date(), deletedById: ids.actor }) },
    })).id;
    const visits = () => prisma.visit.findMany({ where: { personId } });
    const before = await visits();
    const send = {
        add: async () => (await import('@/app/api/facility/visits/insert/route')).POST(request('/insert', 'POST', { personId, arrivedAt, departedAt })),
        correct: async () => (await import('@/app/api/facility/visits/route')).PATCH(request('', 'PATCH', { visitId, arrivedAt: movedArrival })),
        remove: async () => (await import('@/app/api/facility/visits/route')).DELETE(request('', 'DELETE', { visitId })),
        restore: async () => (await import('@/app/api/facility/visits/restore/route')).POST(request('/restore', 'POST', { visitId })),
    };
    const res = await send[action]();
    return { res, before, after: await visits() };
}

describe.each(['isBoardMember', 'isSysadmin'] as const)('as %s', (role) => {
    describe.each(ACTIONS)('%s', (action) => {
        it.each(['actor', 'housemate'] as const)('is refused for the %s, pointing to My Visits', async (subject) => {
            const { res, before, after } = await run(action, ids[subject], role);
            expect(res.status).toBe(403);
            expect((await res.json()).error).toBe(ownHouseholdRefusal);
            expect(after).toEqual(before);
        });

        it('is refused for someone in an archived household, as archived and not as missing', async () => {
            const { res, before, after } = await run(action, ids.archived, role);
            expect(res.status).toBe(409);
            expect((await res.json()).error).toBe(archivedRefusal);
            expect(after).toEqual(before);
        });

        it('works for someone in another live household', async () => {
            const { res, before, after } = await run(action, ids.other, role);
            expect(res.status).toBe(200);
            expect(after).not.toEqual(before);
        });
    });
});
