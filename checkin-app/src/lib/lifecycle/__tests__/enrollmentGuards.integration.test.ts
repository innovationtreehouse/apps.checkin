/**
 * @jest-environment node
 */
/**
 * Runs the enrollment machine on Postgres, over every row shape its CHECK constraints
 * allow, and shows they refuse the rest. Each event must take
 * exactly its declared from-states and land each on its to-state, leaving a refused
 * row on the diagram; and every filter must take on Postgres exactly the rows the
 * in-memory admission check says it takes.
 */
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import type { FeeHelpRequest } from '@/generated/prisma/client';
import { matchesWhere } from '@/lib/lifecycle/admission';
import { applySteps } from '@/lib/lifecycle/machine';
import { withdrawEnrollment } from '@/lib/programs/enrollmentCommands';
import { ENROLLMENT, classify, enumerateEnrollmentRows, toRow, type EnrollmentEvent, type EnrollmentRow } from '@/lib/programs/enrollmentState';
import { fixtureProgramName } from '@/test-helpers/programName';

const TAG = 'enrollment-guards-test';
const STAMP = new Date('2026-01-01T00:00:00Z');

/** The feeHelpRequest each event leaves on a row it takes. */
const FEE_HELP_AFTER: Record<EnrollmentEvent, FeeHelpRequest | null> = {
    apply: 'OPEN',
    holdFailed: 'OPEN',
    holdFailedRetry: 'OPEN',
    manualHold: 'OPEN',
    activateHeld: 'NONE',
    activateUnheld: 'NONE',
    approveHeld: 'NONE',
    approveUnheld: 'NONE',
    enrollByHandHeld: 'NONE',
    enrollByHandUnheld: 'NONE',
    denyHeld: 'DENIED',
    denyUnheld: 'DENIED',
    withdraw: 'NONE',
    reenrollPaid: 'NONE',
    reenrollComp: 'NONE',
    confirmPaid: 'NONE',
    confirmComp: 'NONE',
    healStrandedHold: null,
};

describe('enrollment machine on real rows', () => {
    let programId: number;
    let personId: number;
    let householdId: number;

    beforeAll(async () => {
        const person = await fixtureClient.person.create({
            data: { name: 'Guard Row', email: `${TAG}@example.com`, isHouseholdLead: true, household: { create: { name: TAG } } },
        });
        personId = person.id;
        householdId = person.householdId;
        const leaderId = (await fixtureClient.person.create({ data: { name: 'Program Leader', householdId } })).id;
        const program = await prisma.program.create({
            data: { leadMentorId: leaderId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName(TAG), enrollmentStatus: 'OPEN' },
        });
        programId = program.id;
        await fixtureClient.programParticipant.create({ data: { programId, personId, status: 'PENDING' } });
    });

    afterAll(async () => {
        await fixtureClient.programParticipant.deleteMany({ where: { programId } });
        await prisma.program.delete({ where: { id: programId } });
        await prisma.person.deleteMany({ where: { householdId } });
        await prisma.household.delete({ where: { id: householdId } });
    });

    const key = () => ({ programId_personId: { programId, personId } });

    /** The row shape as the database holds it, with the old flags a write leaves beside it. */
    const dbRow = (shape: EnrollmentRow) => ({
        status: shape.status,
        inventoryHeldAt: shape.inventoryHeldAt ? STAMP : null,
        feeHelpRequest: shape.feeHelpRequest,
        isPaymentPlanRequested: shape.feeHelpRequest === 'OPEN',
        paymentPlanDeniedAt: shape.feeHelpRequest === 'DENIED' && shape.inventoryHeldAt ? STAMP : null,
    });

    async function seed(shape: EnrollmentRow) {
        await fixtureClient.programParticipant.update({ where: key(), data: dbRow(shape) });
    }

    const LEGAL = enumerateEnrollmentRows().filter((shape) => classify(shape) !== null);
    const ILLEGAL = enumerateEnrollmentRows().filter((shape) => classify(shape) === null);

    const read = () => prisma.programParticipant.findUniqueOrThrow({ where: key() });
    const state = async () => classify(toRow(await read()));

    const unpaid: EnrollmentRow = { status: 'PENDING', inventoryHeldAt: false, feeHelpRequest: 'NONE' };
    const holdFailed: EnrollmentRow = { ...unpaid, feeHelpRequest: 'OPEN' };
    const denied: EnrollmentRow = { ...unpaid, feeHelpRequest: 'DENIED' };
    const held: EnrollmentRow = { status: 'PENDING', inventoryHeldAt: true, feeHelpRequest: 'OPEN' };

    it('the 24 row shapes are 8 the database holds and 16 it refuses', () => {
        expect([LEGAL.length, ILLEGAL.length]).toEqual([8, 16]);
    });

    it.each(ILLEGAL)('Postgres refuses $status, held $inventoryHeldAt, ask $feeHelpRequest', async (shape) => {
        await seed(unpaid);
        const broken = [
            ...(shape.feeHelpRequest !== 'NONE' && shape.status !== 'PENDING' ? ['participant_fee_help_only_pending'] : []),
            ...(shape.inventoryHeldAt && (shape.status !== 'PENDING' || shape.feeHelpRequest === 'NONE') ? ['participant_hold_needs_fee_help'] : []),
        ];
        const error = await seed(shape).then(() => null, (e: unknown) => String(e));
        expect(broken.some((constraint) => error?.includes(constraint))).toBe(true);
        expect(await state()).toBe('PENDING_UNPAID');
    });

    it.each(Object.keys(ENROLLMENT.events) as EnrollmentEvent[])('%s takes its from-states, lands on its to-state with its feeHelpRequest, and leaves a refused row on the diagram', async (event) => {
        const spec = ENROLLMENT.events[event];
        const admitted = new Set<string>();
        const refusedOffDiagram: string[] = [];
        const landed: Record<string, string | null> = {};
        const feeHelp: Record<string, FeeHelpRequest> = {};
        for (const shape of LEGAL) {
            const from = String(classify(shape));
            await seed(shape);
            const moved = await applySteps(prisma, ENROLLMENT, { programId, personId }, event, { record: 'none' });
            if (!moved.applied) {
                if ((await state()) === null) refusedOffDiagram.push(from);
                continue;
            }
            admitted.add(from);
            const row = await read();
            landed[from] = classify(toRow(row));
            feeHelp[from] = row.feeHelpRequest;
        }
        const from: readonly string[] = spec.from;
        const feeHelpAfter = FEE_HELP_AFTER[event];
        expect([...admitted].sort()).toEqual([...from].sort());
        expect(landed).toEqual(Object.fromEntries(from.map((f) => [f, spec.to])));
        if (feeHelpAfter) expect(feeHelp).toEqual(Object.fromEntries(from.map((f) => [f, feeHelpAfter])));
        expect(refusedOffDiagram).toEqual([]);
    });

    const filters = [
        ...Object.entries(ENROLLMENT.steps).map(([name, step]) => [`step ${name}`, step.where] as const),
        ...Object.entries(ENROLLMENT.removals).map(([name, removal]) => [`removal ${name}`, removal.where] as const),
    ];

    it.each(filters)('%s takes on Postgres exactly the rows the in-memory check says it takes', async (_name, where) => {
        const disagreements: string[] = [];
        for (const shape of LEGAL) {
            await seed(shape);
            const inMemory = matchesWhere(dbRow(shape), where);
            const onPostgres = (await prisma.programParticipant.count({ where: { programId, personId, AND: [where] } })) === 1;
            if (inMemory !== onPostgres) disagreements.push(`${JSON.stringify(shape)}: in memory ${inMemory}, on Postgres ${onPostgres}`);
        }
        expect(disagreements).toEqual([]);
    });

    it('denyUnheld records DENIED while the old flags read as an unpaid claim', async () => {
        await seed(holdFailed);
        const moved = await applySteps(prisma, ENROLLMENT, { programId, personId }, 'denyUnheld', { record: 'none' });
        const row = await read();
        expect(moved.applied).toBe(true);
        expect(classify(toRow(row))).toBe('PENDING_DENIED');
        expect(row.isPaymentPlanRequested).toBe(false);
        expect(row.paymentPlanDeniedAt).toBeNull();
    });

    it('takeHold matches no refused place without a hold', async () => {
        await seed(denied);
        const { takeHold } = ENROLLMENT.steps;
        const { count } = await fixtureClient.programParticipant.updateMany({
            where: { programId, personId, ...takeHold.where },
            data: takeHold.data(new Date()),
        });
        const row = await read();
        expect(count).toBe(0);
        expect(row.inventoryHeldAt).toBeNull();
        expect(row.feeHelpRequest).toBe('DENIED');
    });

    it('a place refused without a hold takes no fresh request or hold', async () => {
        await seed(holdFailed);
        await applySteps(prisma, ENROLLMENT, { programId, personId }, 'denyUnheld', { record: 'none' });
        const reapplied = await applySteps(prisma, ENROLLMENT, { programId, personId }, 'apply', { record: 'none' });
        const withoutHold = await applySteps(prisma, ENROLLMENT, { programId, personId }, 'holdFailed', { record: 'none' });
        const row = await read();
        expect(reapplied.applied).toBe(false);
        expect(withoutHold.applied).toBe(false);
        expect({ inventoryHeldAt: row.inventoryHeldAt, isPaymentPlanRequested: row.isPaymentPlanRequested, feeHelpRequest: row.feeHelpRequest })
            .toEqual({ inventoryHeldAt: null, isPaymentPlanRequested: false, feeHelpRequest: 'DENIED' });
    });

    it('withdrawing a held place clears the hold in the same write and reports it once', async () => {
        await seed(held);
        const first = await prisma.$transaction((tx) => withdrawEnrollment(tx, { programId, personId }, {}, new Date()));
        const second = await prisma.$transaction((tx) => withdrawEnrollment(tx, { programId, personId }, {}, new Date()));
        const row = await read();
        expect(first?.heldReleased).toBe(1);
        expect(second).toBeNull();
        expect({ status: row.status, inventoryHeldAt: row.inventoryHeldAt, feeHelpRequest: row.feeHelpRequest })
            .toEqual({ status: 'WITHDRAWN', inventoryHeldAt: null, feeHelpRequest: 'NONE' });
    });

    it('withdrawing an unheld place releases nothing', async () => {
        await seed(unpaid);
        const result = await prisma.$transaction((tx) => withdrawEnrollment(tx, { programId, personId }, {}, new Date()));
        expect(result?.heldReleased).toBe(0);
    });
});
