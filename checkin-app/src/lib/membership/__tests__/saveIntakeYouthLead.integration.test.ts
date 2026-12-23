/**
 * @jest-environment node
 */
/** A household lead given an under-18 date of birth on the application keeps the date and stays a lead. */
import prisma from '@/lib/prisma';
import { saveIntake } from '@/lib/membership/intake';
import { fixtureClient } from '@/lib/dev/fixtureClient';

jest.mock('@/lib/email', () => ({ runPaced: (tasks: Array<() => Promise<unknown>>) => Promise.all(tasks.map((t) => t())), sendEmail: jest.fn().mockResolvedValue(true) }));

const TAG = 'save-intake-youth-lead-test';
const YOUTH_DOB = `${new Date().getUTCFullYear() - 16}-01-01`;

describe('saveIntake with an under-18 date for someone already a lead', () => {
    let callerId: number, otherLeadId: number;

    async function wipe() {
        const households = (await prisma.household.findMany({ where: { name: { contains: TAG } }, select: { id: true } })).map((h) => h.id);
        const people = (await prisma.person.findMany({ where: { householdId: { in: households } }, select: { id: true } })).map((p) => p.id);
        await prisma.auditLog.deleteMany({ where: { OR: [{ actorId: { in: people } }, { tableName: 'Person', affectedEntityId: { in: people } }] } });
        await prisma.person.deleteMany({ where: { id: { in: people } } });
        await prisma.household.deleteMany({ where: { id: { in: households } } });
    }

    beforeEach(async () => {
        await wipe();
        const { id: householdId } = await prisma.household.create({ data: { name: `Family ${TAG}` } });
        const lead = (name: string) =>
            fixtureClient.person.create({ data: { name, email: `${name}-${TAG}@example.com`, isHouseholdLead: true, isDeclaredAdult: true, householdId } });
        callerId = (await lead('caller')).id;
        otherLeadId = (await lead('other')).id;
    });

    afterAll(async () => {
        await wipe();
        await prisma.$disconnect();
    });

    it.each(['caller', 'other'] as const)('saves the date for the %s lead, who stays a lead', async (who) => {
        const { rejections } = await saveIntake(callerId, who === 'caller'
            ? { primaryParent: { dob: YOUTH_DOB, over25: false } }
            : { secondaryParent: { id: otherLeadId, dob: YOUTH_DOB, over25: false } });

        expect(rejections).toEqual([]);
        const saved = await prisma.person.findUniqueOrThrow({
            where: { id: who === 'caller' ? callerId : otherLeadId },
            select: { dateOfBirth: true, isDeclaredAdult: true, isHouseholdLead: true },
        });
        expect(saved).toEqual({ dateOfBirth: new Date(`${YOUTH_DOB}T00:00:00Z`), isDeclaredAdult: false, isHouseholdLead: true });
    });
});
