/**
 * @jest-environment node
 */
/**
 * Runs every declared enrollment guard on Postgres, over every on-diagram row shape.
 * The guard must admit exactly its declared from-states, each admitted row must
 * classify to its declared to-state afterwards, and a row it refuses must still classify.
 */
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import type { FeeHelpRequest } from '@/generated/prisma/client';
import { withdrawEnrollment } from '@/lib/programs/enrollmentCommands';
import {
    ENROLLMENT_GUARDS,
    ENROLLMENT_WRITES,
    classify,
    enumerateEnrollmentRows,
    toRow,
    type EnrollmentGuard,
    type EnrollmentGuardName,
    type EnrollmentRow,
    type EnrollmentWrite,
    type EnrollmentWriteName,
} from '@/lib/programs/enrollmentState';

const TAG = 'enrollment-guards-test';
const writes: Record<EnrollmentWriteName, EnrollmentWrite> = ENROLLMENT_WRITES;
const guards: Record<string, EnrollmentGuard> = ENROLLMENT_GUARDS;

/** The release 1 backfill's mapping of the old flags. */
function backfilled(shape: EnrollmentRow): FeeHelpRequest {
    if (shape.status !== 'PENDING') return 'NONE';
    if (shape.isPaymentPlanRequested) return 'OPEN';
    return shape.paymentPlanDeniedAt ? 'DENIED' : 'NONE';
}

/** The feeHelpRequest each guard leaves on a row it takes. */
const FEE_HELP_AFTER: Record<string, FeeHelpRequest> = {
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
} satisfies Record<EnrollmentGuardName, FeeHelpRequest>;

describe('enrollment guards on real rows', () => {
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

    async function seed(shape: EnrollmentRow, feeHelpRequest: FeeHelpRequest = backfilled(shape)) {
        const now = new Date();
        await fixtureClient.programParticipant.update({
            where: key(),
            data: {
                status: shape.status,
                isPaymentPlanRequested: shape.isPaymentPlanRequested,
                inventoryHeldAt: shape.inventoryHeldAt ? now : null,
                paymentPlanDeniedAt: shape.paymentPlanDeniedAt ? now : null,
                feeHelpRequest,
            },
        });
    }

    const unpaid: EnrollmentRow = { status: 'PENDING', inventoryHeldAt: false, isPaymentPlanRequested: false, paymentPlanDeniedAt: false };
    const held: EnrollmentRow = { status: 'PENDING', inventoryHeldAt: true, isPaymentPlanRequested: true, paymentPlanDeniedAt: false };

    it.each(Object.entries(guards))('%s admits its from-states, lands on its to-state with its feeHelpRequest, and leaves a refused row on the diagram', async (name, guard) => {
        const admittedBy = guard.admittedBy ?? guard.steps[guard.steps.length - 1];
        const admitted = new Set<string>();
        const refusedOffDiagram: string[] = [];
        const landed: Record<string, string | null> = {};
        const feeHelp: Record<string, FeeHelpRequest> = {};
        for (const shape of enumerateEnrollmentRows()) {
            const from = classify(shape);
            if (from === null) continue;
            await seed(shape);
            let took = false;
            for (const step of guard.steps) {
                const { count } = await fixtureClient.programParticipant.updateMany({
                    where: { programId, personId, ...writes[step].where },
                    data: writes[step].data(new Date()),
                });
                if (step === admittedBy) took = count > 0;
            }
            if (!took) {
                if (classify(toRow(await prisma.programParticipant.findUniqueOrThrow({ where: key() }))) === null) refusedOffDiagram.push(from);
                continue;
            }
            admitted.add(from);
            const row = await prisma.programParticipant.findUniqueOrThrow({ where: key() });
            landed[from] = classify(toRow(row));
            feeHelp[from] = row.feeHelpRequest;
        }
        expect([...admitted].sort()).toEqual([...guard.from].sort());
        expect(landed).toEqual(Object.fromEntries(guard.from.map((from) => [from, guard.to])));
        expect(feeHelp).toEqual(Object.fromEntries(guard.from.map((from) => [from, FEE_HELP_AFTER[name]])));
        expect(refusedOffDiagram).toEqual([]);
    });

    it('denyUnheld records DENIED while the old flags read as an unpaid claim', async () => {
        await seed({ ...unpaid, isPaymentPlanRequested: true });
        const { count } = await fixtureClient.programParticipant.updateMany({
            where: { programId, personId, ...writes.denyUnheld.where },
            data: writes.denyUnheld.data(new Date()),
        });
        const row = await prisma.programParticipant.findUniqueOrThrow({ where: key() });
        expect(count).toBe(1);
        expect(row.feeHelpRequest).toBe('DENIED');
        expect(classify(toRow(row))).toBe('PENDING_UNPAID');
    });

    it('takeHold matches no refused place without a hold', async () => {
        await seed(unpaid, 'DENIED');
        const { count } = await fixtureClient.programParticipant.updateMany({
            where: { programId, personId, ...writes.takeHold.where },
            data: writes.takeHold.data(new Date()),
        });
        const row = await prisma.programParticipant.findUniqueOrThrow({ where: key() });
        expect(count).toBe(0);
        expect(row.inventoryHeldAt).toBeNull();
        expect(row.feeHelpRequest).toBe('DENIED');
    });

    it('withdrawing a held place clears the hold in the same write and reports it once', async () => {
        await seed(held);
        const first = await prisma.$transaction((tx) => withdrawEnrollment(tx, { programId, personId }, {}, new Date()));
        const second = await prisma.$transaction((tx) => withdrawEnrollment(tx, { programId, personId }, {}, new Date()));
        const row = await prisma.programParticipant.findUniqueOrThrow({ where: key() });
        expect(first).toEqual({ heldReleased: 1 });
        expect(second).toBeNull();
        expect({ status: row.status, inventoryHeldAt: row.inventoryHeldAt, feeHelpRequest: row.feeHelpRequest })
            .toEqual({ status: 'WITHDRAWN', inventoryHeldAt: null, feeHelpRequest: 'NONE' });
    });

    it('withdrawing an unheld place releases nothing', async () => {
        await seed(unpaid);
        const result = await prisma.$transaction((tx) => withdrawEnrollment(tx, { programId, personId }, {}, new Date()));
        expect(result).toEqual({ heldReleased: 0 });
    });
});
