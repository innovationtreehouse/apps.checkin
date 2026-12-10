/**
 * @jest-environment node
 */
/**
 * Runs the enrollment machine on Postgres, over every row shape. Each event must take
 * exactly its declared from-states and land each on its to-state, leaving a refused
 * row on the diagram; and every filter must take on Postgres exactly the rows the
 * in-memory admission check says it takes.
 */
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { matchesWhere } from '@/lib/lifecycle/admission';
import { applySteps } from '@/lib/lifecycle/machine';
import { ENROLLMENT, classify, enumerateEnrollmentRows, toRow, type EnrollmentEvent, type EnrollmentRow } from '@/lib/programs/enrollmentState';

const TAG = 'enrollment-guards-test';
const STAMP = new Date('2026-01-01T00:00:00Z');

describe('enrollment machine on real rows', () => {
    let programId: number;
    let personId: number;
    let householdId: number;

    beforeAll(async () => {
        const person = await prisma.person.create({
            data: { name: 'Guard Row', email: `${TAG}@example.com`, household: { create: { name: TAG } } },
        });
        personId = person.id;
        householdId = person.householdId;
        const program = await prisma.program.create({
            data: { appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), name: TAG, enrollmentStatus: 'OPEN' },
        });
        programId = program.id;
        await fixtureClient.programParticipant.create({ data: { programId, personId, status: 'PENDING' } });
    });

    afterAll(async () => {
        await fixtureClient.programParticipant.deleteMany({ where: { programId } });
        await prisma.program.delete({ where: { id: programId } });
        await prisma.person.delete({ where: { id: personId } });
        await prisma.household.delete({ where: { id: householdId } });
    });

    const key = () => ({ programId_personId: { programId, personId } });

    /** The row shape as the database holds it. */
    const dbRow = (shape: EnrollmentRow) => ({
        status: shape.status,
        isPaymentPlanRequested: shape.isPaymentPlanRequested,
        inventoryHeldAt: shape.inventoryHeldAt ? STAMP : null,
        paymentPlanDeniedAt: shape.paymentPlanDeniedAt ? STAMP : null,
    });

    async function seed(shape: EnrollmentRow) {
        await fixtureClient.programParticipant.update({ where: key(), data: dbRow(shape) });
    }

    const state = async () => classify(toRow(await prisma.programParticipant.findUniqueOrThrow({ where: key() })));

    it.each(Object.keys(ENROLLMENT.events) as EnrollmentEvent[])('%s takes its from-states, lands on its to-state, and leaves a refused row on the diagram', async (event) => {
        const spec = ENROLLMENT.events[event];
        const admitted = new Set<string>();
        const refusedOffDiagram: string[] = [];
        const landed: Record<string, string | null> = {};
        for (const shape of enumerateEnrollmentRows()) {
            const from = classify(shape);
            if (from === null) continue;
            await seed(shape);
            const moved = await applySteps(prisma, ENROLLMENT, { programId, personId }, event, { record: 'none' });
            if (!moved.applied) {
                if ((await state()) === null) refusedOffDiagram.push(from);
                continue;
            }
            admitted.add(from);
            landed[from] = await state();
        }
        const from: readonly string[] = spec.from;
        expect([...admitted].sort()).toEqual([...from].sort());
        expect(landed).toEqual(Object.fromEntries(from.map((f) => [f, spec.to])));
        expect(refusedOffDiagram).toEqual([]);
    });

    const filters = [
        ...Object.entries(ENROLLMENT.steps).map(([name, step]) => [`step ${name}`, step.where] as const),
        ...Object.entries(ENROLLMENT.removals).map(([name, removal]) => [`removal ${name}`, removal.where] as const),
    ];

    it.each(filters)('%s takes on Postgres exactly the rows the in-memory check says it takes', async (_name, where) => {
        const disagreements: string[] = [];
        for (const shape of enumerateEnrollmentRows()) {
            await seed(shape);
            const inMemory = matchesWhere(dbRow(shape), where);
            const onPostgres = (await prisma.programParticipant.count({ where: { programId, personId, AND: [where] } })) === 1;
            if (inMemory !== onPostgres) disagreements.push(`${JSON.stringify(shape)}: in memory ${inMemory}, on Postgres ${onPostgres}`);
        }
        expect(disagreements).toEqual([]);
    });
});
