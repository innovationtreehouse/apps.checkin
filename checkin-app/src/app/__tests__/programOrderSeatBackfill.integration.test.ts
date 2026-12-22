/**
 * @jest-environment node
 */
/**
 * The ProgramOrderSeat backfill records every seat an order spent without a row
 * of its own: a place still carrying its order (held or not), a removed place's
 * DELETE audit, a withdrawn place's EDIT audit, and an audited person since merged
 * away, who is followed to the record that survives.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { fixtureProgramName } from '@/test-helpers/programName';

const TAG = 'program-order-seat-backfill-test';
const MIGRATION = join(__dirname, '..', '..', '..', 'prisma', 'migrations', '20261221150000_program_order_seat_backfill_rerun', 'migration.sql');

/** The migration's backfill statement alone, without its transaction. */
function backfillSql(): string {
    const sql = readFileSync(MIGRATION, 'utf8');
    const start = sql.indexOf('WITH RECURSIVE');
    const end = sql.indexOf('ON CONFLICT DO NOTHING;');
    if (start < 0 || end < 0) throw new Error('backfill statement not found in the migration');
    return sql.slice(start, end + 'ON CONFLICT DO NOTHING'.length);
}

describe('ProgramOrderSeat backfill', () => {
    let programId: number;
    let householdId: number;
    let keeper: number;
    let held: number;
    let withdrawn: number;
    // A person id no row carries any more: merged into the keeper.
    const mergedAway = 1_900_000_000 + Math.floor(Math.random() * 1_000_000);
    const order = (label: string) => `${TAG}-${label}`;
    const withdrawnAt = new Date('2026-03-04T05:06:07Z');

    const person = async (label: string) =>
        (await fixtureClient.person.create({ data: { name: `${label} ${TAG}`, email: `${label}-${TAG}@example.com`, householdId } })).id;

    beforeAll(async () => {
        householdId = (await prisma.household.create({ data: { name: `HH ${TAG}` } })).id;
        programId = (await prisma.program.create({
            data: { leadMentorId: (await fixtureClient.person.create({ data: { name: `Leader ${TAG}`, householdId } })).id, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName(`Program ${TAG}`), enrollmentStatus: 'OPEN', offSaleAt: new Date('2999-01-01'), maxParticipants: 10 },
        })).id;
        keeper = await person('keeper');
        held = await person('held');
        withdrawn = await person('withdrawn');

        // An ACTIVE place that still carries a hold and its order.
        await fixtureClient.programParticipant.create({
            data: { programId, personId: held, status: 'ACTIVE', shopifyOrderId: order('held'), inventoryHeldAt: new Date() },
        });
        // A withdrawn place whose re-enrolment cleared the order: only its EDIT audit names it.
        await fixtureClient.programParticipant.create({ data: { programId, personId: withdrawn, status: 'PENDING', pendingSince: new Date() } });
        await prisma.auditLog.create({
            data: {
                actorId: keeper, action: 'EDIT', tableName: 'ProgramParticipant', affectedEntityId: withdrawn, secondaryAffectedEntity: programId,
                newData: { status: 'WITHDRAWN', shopifyOrderId: order('withdrawn') }, timestamp: withdrawnAt,
            },
        });
        // A removed place of a person since merged into the keeper.
        await prisma.auditLog.create({
            data: {
                actorId: keeper, action: 'DELETE', tableName: 'ProgramParticipant', affectedEntityId: mergedAway, secondaryAffectedEntity: programId,
                oldData: { status: 'ACTIVE', shopifyOrderId: order('removed') },
            },
        });
        await prisma.personMerge.create({ data: { fromId: mergedAway, toId: keeper, snapshot: {} } });
    });

    afterAll(async () => {
        await prisma.auditLog.deleteMany({ where: { tableName: 'ProgramParticipant', secondaryAffectedEntity: programId } });
        await prisma.personMerge.deleteMany({ where: { fromId: mergedAway } });
        await fixtureClient.programParticipant.deleteMany({ where: { programId } });
        await prisma.program.delete({ where: { id: programId } });
        await prisma.person.deleteMany({ where: { householdId } });
        await prisma.household.delete({ where: { id: householdId } });
        await prisma.$disconnect();
    });

    it('records each seat once, however often it runs', async () => {
        await prisma.$executeRawUnsafe(backfillSql());
        await prisma.$executeRawUnsafe(backfillSql());

        const seats = await prisma.programOrderSeat.findMany({ where: { programId }, orderBy: { shopifyOrderId: 'asc' } });
        expect(seats.map(({ shopifyOrderId, personId }) => ({ shopifyOrderId, personId }))).toEqual([
            { shopifyOrderId: order('held'), personId: held },
            { shopifyOrderId: order('removed'), personId: keeper },
            { shopifyOrderId: order('withdrawn'), personId: withdrawn },
        ]);
        expect(seats.find((s) => s.personId === withdrawn)?.seatedAt).toEqual(withdrawnAt);
    });
});
