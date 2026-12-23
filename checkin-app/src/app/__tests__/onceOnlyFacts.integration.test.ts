/**
 * @jest-environment node
 */
/**
 * The four once-only finance facts (order reversal, refund restock, refund
 * settlement, test-order return) are kept once by their table's key, write no
 * audit-log note, and are copied from the audit-log notes by the migration.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { activateProgramEnrollment } from '@/lib/programs/activateEnrollment';
import {
    insertRefundSettlement,
    insertRestock,
    insertTestOrderStockReturn,
    raiseReversalByOrderId,
} from '@/lib/finance/reconcile/reversals';
import { recordReversal } from '@/lib/finance/reconcile/exceptions';
import { orderLines } from '@/lib/shopifyRead/client';
import { adjustProgramInventory } from '@/lib/shopify/stock';
import { systemActor } from '@/lib/auditActor';
import type { Prisma } from '@/generated/prisma/client';
import type { TxClient } from '@/lib/db-client';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { Client } from 'pg';
import { fixtureProgramName } from '@/test-helpers/programName';

jest.mock('@/lib/shopify/stock', () => ({
    adjustProgramInventory: jest.fn().mockResolvedValue(true),
    changeProgramStockWith: jest.fn((...a: unknown[]) => jest.requireActual('@/test-helpers/stockWith').forwardStockWith(...a)),
    nudgeProgramStock: jest.fn(),
}));
jest.mock('@/lib/shopifyRead/client', () => ({
    ...jest.requireActual('@/lib/shopifyRead/client'),
    orderLines: jest.fn(),
}));
jest.mock('@/lib/email', () => ({
    sendEmail: jest.fn().mockResolvedValue(true),
    runPaced: (tasks: Array<() => Promise<unknown>>) => Promise.all(tasks.map((t) => t())),
}));
const mockAdjust = adjustProgramInventory as jest.Mock;
const mockOrderLines = orderLines as jest.Mock;

const TAG = 'once-only-facts-test';
const VARIANT = `variant-${TAG}`;
const MIGRATION = join(__dirname, '../../../prisma/migrations/20261201180000_once_only_facts_second_copy/migration.sql');
const uid = (label: string) => `${TAG}-${label}-${Math.random().toString(36).slice(2)}`;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Stock moves a refund made, as [delta, reason]. */
const refundMoves = () => mockAdjust.mock.calls.filter(([, , reason]) => String(reason).startsWith('refund')).map(([, delta, reason]) => [delta, reason]);

/** The audit-log notes the facts were once kept as. */
const LEGACY_LABELS = ['ShopifyOrderReversal', 'ShopifyRefundRestock', 'ShopifyRefundSettlement', 'ShopifyTestOrderStock'];

/** An audit-log note as code before the fact tables wrote it. */
const legacyNote = (db: TxClient | typeof prisma, tableName: string, newData: Prisma.InputJsonObject, programId?: number) =>
    db.auditLog.create({
        data: {
            ...systemActor('webhook:shopify-refund'),
            action: 'CREATE',
            tableName,
            affectedEntityId: programId ?? 0,
            secondaryAffectedEntity: programId ?? null,
            newData,
        },
    });

let programId: number;
let householdId: number;
let nextPerson = 0;

async function child(status: 'PENDING' | 'ACTIVE', shopifyOrderId: string | null = null): Promise<number> {
    const p = await fixtureClient.person.create({ data: { name: `Child ${TAG}`, email: `child-${nextPerson++}-${TAG}@example.com`, householdId } });
    await fixtureClient.programParticipant.create({ data: { programId, personId: p.id, status, pendingSince: status === 'PENDING' ? new Date() : null, shopifyOrderId } });
    return p.id;
}

beforeAll(async () => {
    householdId = (await prisma.household.create({ data: { name: `HH ${TAG}` } })).id;
    const leaderId = (await fixtureClient.person.create({ data: { name: `Leader ${TAG}`, isHouseholdLead: true, householdId } })).id;
    programId = (await prisma.program.create({
        data: { leadMentorId: leaderId, appliesToYear: 2026, startAt: new Date('2999-06-01'), endAt: new Date('2999-12-31'), ...fixtureProgramName(`Program ${TAG}`), enrollmentStatus: 'OPEN', offSaleAt: new Date('2999-05-01'), shopifyVariantId: VARIANT, maxParticipants: 5 },
    })).id;
});

beforeEach(() => {
    jest.clearAllMocks();
    mockOrderLines.mockResolvedValue([]);
});

afterAll(async () => {
    await prisma.paymentException.deleteMany({ where: { shopifyOrderId: { startsWith: `${TAG}-` } } });
    await prisma.auditLog.deleteMany({ where: { actorSystem: { in: ['webhook:shopify-refund', 'webhook:shopify-order'] }, secondaryAffectedEntity: programId } });
    await prisma.orderReversal.deleteMany({ where: { shopifyOrderId: { startsWith: `${TAG}-` } } });
    await prisma.refundRestock.deleteMany({ where: { refundId: { startsWith: `${TAG}-` } } });
    await prisma.refundRestockSettlement.deleteMany({ where: { refundId: { startsWith: `${TAG}-` } } });
    await prisma.testOrderStockReturn.deleteMany({ where: { orderLegacyId: { startsWith: `${TAG}-` } } });
    await fixtureClient.programParticipant.deleteMany({ where: { programId } });
    await prisma.program.delete({ where: { id: programId } });
    await prisma.person.deleteMany({ where: { householdId } });
    await prisma.household.delete({ where: { id: householdId } });
    await prisma.$disconnect();
});

describe('insert-once, with no lock taken', () => {
    /** Runs `insert` in `n` transactions at once, each holding its row a moment before committing. */
    const race = (n: number, insert: (tx: TxClient) => Promise<boolean>) =>
        Promise.all(Array.from({ length: n }, () => prisma.$transaction(async (tx) => {
            const won = await insert(tx);
            await pause(200);
            return won;
        }, { timeout: 20_000 })));

    it('concurrent claims of one refund settlement: exactly one wins', async () => {
        const refundId = uid('settle');
        const won = await race(2, (tx) => insertRefundSettlement(tx, refundId, programId));
        expect(won.filter(Boolean)).toHaveLength(1);
        expect(await prisma.refundRestockSettlement.count({ where: { refundId } })).toBe(1);
    });

    it('concurrent claims of one test-order return: exactly one wins', async () => {
        const oid = uid('test-order');
        const won = await race(2, (tx) => insertTestOrderStockReturn(tx, oid, programId));
        expect(won.filter(Boolean)).toHaveLength(1);
        expect(await prisma.testOrderStockReturn.count({ where: { orderLegacyId: oid } })).toBe(1);
    });

    it("two concurrent records of one refund's restocked lines: one header and one set of lines", async () => {
        const refundId = uid('restock');
        const oid = uid('restock-order');
        const lines = [{ variantId: VARIANT, quantity: 1 }, { variantId: VARIANT, quantity: 2 }];
        const won = await race(2, (tx) => insertRestock(tx, refundId, oid, lines));
        expect(won.filter(Boolean)).toHaveLength(1);
        expect(await prisma.refundRestock.count({ where: { refundId } })).toBe(1);
        expect(await prisma.refundRestockLine.count({ where: { refundId } })).toBe(2);
    });
});

describe('one refund delivered twice while a payment activates', () => {
    it('stock moves once, the restock and the reversal are recorded once, and one flag is raised', async () => {
        const oid = uid('worked');
        const refundId = uid('worked-refund');
        const kid = await child('PENDING');
        mockOrderLines.mockResolvedValue([{ variantId: VARIANT, quantity: 1, currentQuantity: 1 }]);
        const restock = [{ variantId: VARIANT, quantity: 1, lineQuantity: 1, personIds: [kid] }];

        // Holds the place's row, so the activation stops after its reversal check with the order's lock held.
        const holder = new Client({ connectionString: process.env.DATABASE_URL });
        await holder.connect();
        await holder.query('BEGIN');
        await holder.query('SELECT 1 FROM "ProgramParticipant" WHERE "programId" = $1 AND "personId" = $2 FOR UPDATE', [programId, kid]);

        const activation = activateProgramEnrollment({ programId, personIds: [kid], shopifyOrderId: oid, lines: [{ variantId: VARIANT, quantity: 1 }] });
        await pause(1_000);
        const deliveries = Promise.all([1, 2].map(() => raiseReversalByOrderId(oid, 'REFUND', restock, refundId)));
        await pause(500);
        await holder.query('COMMIT');
        await holder.end();

        expect((await activation).activatedCount).toBe(1);
        await deliveries;

        expect((await prisma.programParticipant.findUniqueOrThrow({ where: { programId_personId: { programId, personId: kid } } })).status).toBe('ACTIVE');
        expect(await prisma.refundRestock.findMany({ where: { refundId }, select: { lines: { select: { variantId: true, quantity: true } } } })).toEqual([
            { lines: [{ variantId: VARIANT, quantity: 1 }] },
        ]);
        expect(await prisma.orderReversal.findMany({ where: { shopifyOrderId: oid }, select: { kind: true } })).toEqual([{ kind: 'REFUND' }]);
        expect(await prisma.paymentException.findMany({ where: { shopifyOrderId: oid }, select: { kind: true, personId: true } })).toEqual([{ kind: 'REFUND', personId: kid }]);
        expect(await prisma.refundRestockSettlement.findMany({ where: { refundId }, select: { programId: true } })).toEqual([{ programId }]);
        expect(refundMoves()).toEqual([[-1, 'refund-restocked']]);
        expect(await prisma.auditLog.count({ where: { tableName: { in: LEGACY_LABELS }, OR: [{ secondaryAffectedEntity: programId }, { newData: { path: ['shopifyOrderId'], equals: oid } }, { newData: { path: ['orderLegacyId'], equals: oid } }] } })).toBe(0);
    });
});

describe('the migration copies the audit-log notes', () => {
    class Rollback extends Error {}

    /** The migration's copy statements, which run again safely. */
    function copyStatements(): string[] {
        return readFileSync(MIGRATION, 'utf8')
            .replace(/^--.*$/gm, '')
            .split(';')
            .map((s) => s.trim())
            .filter((s) => s.startsWith('INSERT') || s.startsWith('WITH'));
    }

    it('copies what the searches match, keeps the earliest per key, skips what they cannot match, and changes nothing on a second run', async () => {
        const rev = uid('copy-rev');
        const revNoKind = uid('copy-rev-nokind');
        const refund = uid('copy-refund');
        const oid = uid('copy-order');
        const otherOid = uid('copy-order-later');
        const testOid = uid('copy-test');
        const settleRefund = uid('copy-settle');
        const pid = programId;
        const byOrder = (x: { shopifyOrderId: string }, y: { shopifyOrderId: string }) => (x.shopifyOrderId < y.shopifyOrderId ? -1 : 1);
        const facts = async (tx: TxClient) => ({
            reversals: (await tx.orderReversal.findMany({ where: { shopifyOrderId: { in: [rev, revNoKind] } }, select: { shopifyOrderId: true, kind: true } })).sort(byOrder),
            restocks: await tx.refundRestock.findMany({ where: { refundId: refund }, select: { orderLegacyId: true, lines: { select: { variantId: true, quantity: true }, orderBy: { id: 'asc' } } } }),
            settlements: await tx.refundRestockSettlement.findMany({ where: { refundId: { startsWith: settleRefund } }, select: { refundId: true, programId: true } }),
            testReturns: await tx.testOrderStockReturn.findMany({ where: { orderLegacyId: { startsWith: testOid } }, select: { orderLegacyId: true, programId: true } }),
        });

        let first: Awaited<ReturnType<typeof facts>> | undefined;
        let second: Awaited<ReturnType<typeof facts>> | undefined;
        await expect(prisma.$transaction(async (tx) => {
            await legacyNote(tx, 'ShopifyOrderReversal', { shopifyOrderId: rev, kind: 'REFUND' });
            await legacyNote(tx, 'ShopifyOrderReversal', { shopifyOrderId: rev, kind: 'CHARGEBACK' });
            await legacyNote(tx, 'ShopifyOrderReversal', { shopifyOrderId: revNoKind });

            await legacyNote(tx, 'ShopifyRefundRestock', { refundId: refund, orderLegacyId: oid, variantId: 'a', quantity: 1 });
            await legacyNote(tx, 'ShopifyRefundRestock', { refundId: refund, orderLegacyId: otherOid, variantId: 'b', quantity: 2 });
            await legacyNote(tx, 'ShopifyRefundRestock', { refundId: refund, orderLegacyId: oid, variantId: 'c', quantity: '3' });

            await legacyNote(tx, 'ShopifyRefundSettlement', { key: `${settleRefund}:${pid}` }, pid);
            await legacyNote(tx, 'ShopifyRefundSettlement', { key: `${settleRefund}:${pid}` }, pid);
            await legacyNote(tx, 'ShopifyRefundSettlement', { key: `${settleRefund}-bad-${pid}` }, pid);

            await legacyNote(tx, 'ShopifyTestOrderStock', { key: `test-order:${testOid}:${pid}` }, pid);
            await legacyNote(tx, 'ShopifyTestOrderStock', { key: `${testOid}-noprefix:${pid}` }, pid);
            await legacyNote(tx, 'ShopifyTestOrderStock', { key: `test-order:${testOid}-badsuffix:${pid}x` }, pid);

            for (const stmt of copyStatements()) await tx.$executeRawUnsafe(stmt);
            first = await facts(tx);
            for (const stmt of copyStatements()) await tx.$executeRawUnsafe(stmt);
            second = await facts(tx);
            throw new Rollback();
        }, { timeout: 20_000 })).rejects.toBeInstanceOf(Rollback);

        expect(first).toEqual({
            reversals: [{ shopifyOrderId: rev, kind: 'REFUND' }, { shopifyOrderId: revNoKind, kind: null }].sort(byOrder),
            restocks: [{ orderLegacyId: oid, lines: [{ variantId: 'a', quantity: 1 }, { variantId: 'b', quantity: 2 }] }],
            settlements: [{ refundId: settleRefund, programId: pid }],
            testReturns: [{ orderLegacyId: testOid, programId: pid }],
        });
        expect(second).toEqual(first);
    });
});

describe('recordReversal', () => {
    it('two concurrent calls on one order leave one row', async () => {
        const oid = uid('two');
        await Promise.all([recordReversal(oid, 'REFUND'), recordReversal(oid, 'CANCELLED')]);
        expect(await prisma.orderReversal.count({ where: { shopifyOrderId: oid } })).toBe(1);
    });
});
