/**
 * @jest-environment node
 */
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { deletePerson, LeaderlessDeleteError } from '@/lib/person/householdCommands';

const TAG = 'household-commands-delete-test';

async function cleanup() {
    const households = await prisma.household.findMany({ where: { name: { contains: TAG } }, select: { id: true } });
    const ids = households.map((h) => h.id);
    await prisma.person.deleteMany({ where: { householdId: { in: ids } } });
    await prisma.household.deleteMany({ where: { id: { in: ids } } });
}

async function household(members: { lead: boolean }[]) {
    const { id } = await fixtureClient.household.create({ data: { name: `Family ${TAG}` } });
    const people = [];
    for (const [i, m] of members.entries()) {
        people.push(await fixtureClient.person.create({ data: { name: `Member ${i} ${TAG}`, isDeclaredAdult: true, isHouseholdLead: m.lead, householdId: id } }));
    }
    return { id, people };
}

beforeAll(cleanup);
afterEach(cleanup);
afterAll(cleanup);

describe('deletePerson', () => {
    it('refuses to delete the only lead of a household with other members, and keeps them', async () => {
        const { people: [lead] } = await household([{ lead: true }, { lead: false }]);
        await expect(deletePerson(prisma, lead.id)).rejects.toBeInstanceOf(LeaderlessDeleteError);
        expect(await prisma.person.findUnique({ where: { id: lead.id } })).not.toBeNull();
    });

    it('deletes one of two leads', async () => {
        const { id, people: [lead] } = await household([{ lead: true }, { lead: true }, { lead: false }]);
        await deletePerson(prisma, lead.id);
        expect(await prisma.person.count({ where: { householdId: id, isHouseholdLead: true } })).toBe(1);
    });

    it('deletes a sole lead who is the only member', async () => {
        const { people: [lead] } = await household([{ lead: true }]);
        await deletePerson(prisma, lead.id);
        expect(await prisma.person.findUnique({ where: { id: lead.id } })).toBeNull();
    });

    it('deletes a non-lead from a household that already has no lead', async () => {
        const { id, people: [first] } = await household([{ lead: false }, { lead: false }]);
        await deletePerson(prisma, first.id);
        expect(await prisma.person.count({ where: { householdId: id } })).toBe(1);
    });
});
