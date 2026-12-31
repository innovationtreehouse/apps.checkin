/**
 * @jest-environment node
 */
/**
 * Workflow-mapping's InventorySink driven into the real
 * local-inventory apply, each library on its own throwaway database migrated
 * from its committed migrations. The receipt runs through the library services
 * (proceed → apply → retry-apply) exactly as the routes call them.
 */
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import {
    configureWorkflowMapping,
    getPrisma as getWorkflowPrisma,
    lineItemService,
    receiptService,
    receivingOutcomes,
} from '@checkin/workflow-mapping';
import { type CompletedReceipt, DEFAULT_CURRENCY } from '@checkin/receipt-types';
import { getPrisma as getInventoryPrisma } from '@checkin/local-inventory';
import { createLocalInventorySink } from '../inventorySink';

// The integration global setup's database helpers (CommonJS, untyped).
const { adminClient, withDb } = jest.requireActual<{
    adminClient: (base: string) => import('pg').Client;
    withDb: (base: string, db: string) => string;
}>('../../../../test/integrationDb');

const ORG = { id: 'treehouse', name: 'Treehouse' };
const GTIN = '0011111111110';
const runTag = `${process.env.TEST_RUN_ID ?? process.pid}_${process.env.JEST_WORKER_ID ?? '1'}`;
const DBS = { wm: `wm_x4_${runTag}`, li: `li_x4_${runTag}` };
const base = process.env.TEST_BASE_URL ?? process.env.DATABASE_URL ?? '';

function prismaBin(): string {
    const req = createRequire(resolve(__dirname, '../../../../package.json'));
    const pkg = req('prisma/package.json') as { bin: string | Record<string, string> };
    const rel = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin.prisma;
    return resolve(dirname(req.resolve('prisma/package.json')), rel);
}

function migrate(pkgDir: string, envVar: string, url: string): void {
    execFileSync(process.execPath, [prismaBin(), 'migrate', 'deploy'], {
        cwd: resolve(__dirname, '../../../../../packages', pkgDir),
        env: { ...process.env, [envVar]: url },
        stdio: 'pipe',
    });
}

async function admin<T>(fn: (c: import('pg').Client) => Promise<T>): Promise<T> {
    const c = adminClient(base);
    await c.connect();
    try {
        return await fn(c);
    } finally {
        await c.end();
    }
}

const expense = { fails: true };
let wm: ReturnType<typeof getWorkflowPrisma>;
let li: ReturnType<typeof getInventoryPrisma>;

beforeAll(async () => {
    await admin(async (c) => {
        for (const db of Object.values(DBS)) {
            await c.query(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`);
            await c.query(`CREATE DATABASE "${db}"`);
        }
    });
    process.env.WORKFLOW_MAPPING_DATABASE_URL = withDb(base, DBS.wm);
    process.env.LOCAL_INVENTORY_DATABASE_URL = withDb(base, DBS.li);
    migrate('workflow-mapping', 'WORKFLOW_MAPPING_DATABASE_URL', process.env.WORKFLOW_MAPPING_DATABASE_URL);
    migrate('local-inventory', 'LOCAL_INVENTORY_DATABASE_URL', process.env.LOCAL_INVENTORY_DATABASE_URL);
    wm = getWorkflowPrisma();
    li = getInventoryPrisma();

    configureWorkflowMapping({
        auth: { getPrincipal: async () => ({ id: 1, name: 'Manager' }) },
        org: async () => ORG,
        // The expense leg is a stand-in, so each test chooses whether the money side lands.
        expenseSink: {
            pushReceipt: async () => {
                if (expense.fails) throw new Error('ExpenseSink.pushReceipt not wired');
            },
        },
        inventorySink: createLocalInventorySink(async () => ORG),
    });
}, 120_000);

afterAll(async () => {
    await wm?.$disconnect();
    await li?.$disconnect();
    await admin(async (c) => {
        for (const db of Object.values(DBS)) await c.query(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`);
    });
});

/** A pending_review receipt whose lines are all resolved: line 1 recognized (×2 factor), line 2 delayed. */
async function seedReceipt(receiptId: string, bolts = { quantity: 3, conversionFactor: 2 }, nuts = { quantity: 4, conversionFactor: 1 }): Promise<{ id: number; lineIds: number[] }> {
    const receipt: CompletedReceipt = {
        receiptId,
        orgId: ORG.id,
        submitterId: 99,
        vendorName: null,
        receiptNumber: null,
        orderNumber: null,
        currency: DEFAULT_CURRENCY,
        taxCents: 0,
        shippingCents: 0,
        tipCents: 0, feeCents: 0,
        discountCents: 0,
        receiptTotalCents: 1000,
        receiptDate: null,
        needsReimbursement: false,
        reimbursementFor: null,
        submittedAt: new Date().toISOString(),
        backfill: false,
        isInKind: false,
        lineItems: [
            { receiptLineItemId: 1, lineNumber: 1, description: 'Bolts', partNumber: null, manufacturer: null, quantity: bolts.quantity, unitPriceCents: 200, totalPriceCents: 600, isDelayed: false },
            { receiptLineItemId: 2, lineNumber: 2, description: 'Nuts', partNumber: null, manufacturer: null, quantity: nuts.quantity, unitPriceCents: 100, totalPriceCents: 400, isDelayed: true },
        ],
    };
    const row = await wm.receivedReceipt.create({
        data: {
            orgId: ORG.id,
            receiptId,
            state: 'pending_review',
            receiptJson: JSON.stringify(receipt),
            lineStatuses: {
                create: [
                    { receiptLineItemId: 1, recognitionStatus: 'recognized', assignedGtin13: GTIN, conversionFactor: bolts.conversionFactor, conversionVersion: 1 },
                    { receiptLineItemId: 2, recognitionStatus: 'recognized', assignedGtin13: GTIN, conversionFactor: nuts.conversionFactor, conversionVersion: 1 },
                ],
            },
        },
        include: { lineStatuses: { orderBy: { receiptLineItemId: 'asc' } } },
    });
    return { id: row.id, lineIds: row.lineStatuses.map((l) => l.id) };
}

const stock = async () =>
    (await li.orgItem.findUnique({ where: { orgGtin: { orgId: ORG.id, gtin13: GTIN } } }))?.existingQuantity ?? 0;
const legs = (id: number) => wm.receivedReceipt.findUniqueOrThrow({ where: { id } });

describe('X4 InventorySink → local-inventory apply', () => {
    it('applies a proceeded receipt once, keyed receipt:<id>; its lines lock and a retry never re-sends it', async () => {
        const { id, lineIds } = await seedReceipt('x4-once');
        const before = await stock();

        expect(await receiptService.proceed(id)).toEqual({ state: 'applying' });
        expense.fails = true;
        const result = await receiptService.apply(id);

        // The money leg is down, so the receipt waits in apply_failed — but stock already landed.
        expect(result).toMatchObject({ state: 'apply_failed' });
        expect((await legs(id)).inventoryAppliedAt).not.toBeNull();
        expect(await stock()).toBe(before + 3 * 2);
        const queued = await li.receiveQueue.findMany({ where: { orgId: ORG.id, receiptId: 'x4-once' } });
        // retailer: null crossed as undefined; the queue stores the empty string for "no retailer".
        expect(queued).toEqual([expect.objectContaining({ gtin13: GTIN, quantity: 4, retailer: '' })]);
        expect(await li.receivedInventoryDelta.findMany({ where: { orgId: ORG.id, sourceKey: 'receipt:x4-once' } }))
            .toEqual([expect.objectContaining({ status: 'applied' })]);

        // Inventory already applied: the lines are locked, and the retry leaves stock alone.
        await expect(lineItemService.markNonInventory(id, lineIds[0])).rejects.toMatchObject({ status: 409 });
        expense.fails = false;
        await receiptService.retryApply(id);
        expect(await receiptService.apply(id)).toEqual({ state: 'resolved' });
        expect(await stock()).toBe(before + 3 * 2);
        expect(await li.receivedInventoryDelta.count({ where: { orgId: ORG.id, sourceKey: 'receipt:x4-once' } })).toBe(1);
    });

    it('replays idempotently when the inventory leg is pushed again', async () => {
        const { id } = await seedReceipt('x4-replay');
        await receiptService.proceed(id);
        expense.fails = true;
        await receiptService.apply(id);
        const applied = await stock();

        // The callee committed but the stamp was lost: the retry pushes the same delta again.
        await wm.receivedReceipt.update({ where: { id }, data: { inventoryAppliedAt: null } });
        expense.fails = false;
        await receiptService.retryApply(id);
        expect(await receiptService.apply(id)).toEqual({ state: 'resolved' });

        expect(await stock()).toBe(applied);
        expect((await legs(id)).inventoryAppliedAt).not.toBeNull();
        expect(await li.receiveQueue.count({ where: { orgId: ORG.id, receiptId: 'x4-replay' } })).toBe(1);
    });

    it('lands a replay with a different delta in apply_failed with the 409, never swallowed', async () => {
        const { id, lineIds } = await seedReceipt('x4-mismatch');
        await receiptService.proceed(id);
        expense.fails = true;
        await receiptService.apply(id);
        const applied = await stock();

        await wm.receivedReceipt.update({ where: { id }, data: { inventoryAppliedAt: null } });
        await wm.receivedReceiptLineStatus.update({ where: { id: lineIds[0] }, data: { conversionFactor: 5 } });
        expense.fails = false;
        await receiptService.retryApply(id);
        const result = await receiptService.apply(id);

        expect(result).toEqual({
            state: 'apply_failed',
            error: 'Inventory: This source was already applied with a different inventory delta.',
        });
        const row = await legs(id);
        expect(row.state).toBe('apply_failed');
        expect(row.inventoryAppliedAt).toBeNull();
        expect(await stock()).toBe(applied);
    });

    it('loads part units whose conversion is whole, and a chosen count where it is not, now and on backorder', async () => {
        const { id, lineIds } = await seedReceipt('x4-count', { quantity: 2.5, conversionFactor: 36 }, { quantity: 2.5, conversionFactor: 3 });
        const before = await stock();
        expense.fails = false;
        await expect(receiptService.proceed(id)).rejects.toMatchObject({ message: expect.stringContaining('need a stock count') });

        // The count settles the last line, so saving it sends the receipt on.
        await lineItemService.associateGtin(id, lineIds[1], { gtin13: GTIN, conversionFactor: 3, stockCount: 8 });

        expect((await legs(id)).state).toBe('resolved');
        expect(await stock()).toBe(before + 90);
        expect(await li.receiveQueue.findMany({ where: { orgId: ORG.id, receiptId: 'x4-count' } }))
            .toEqual([expect.objectContaining({ quantity: 8, conversionFactor: 1, receiptQuantity: 2.5, receiptFactor: 3, stockCount: 8 })]);
    });

    it('refuses a delta for another org', async () => {
        const sink = createLocalInventorySink(async () => ORG);
        await expect(
            sink.applyDelta({
                receiptId: 'x4-foreign',
                orgId: 'elsewhere',
                retailer: null,
                lineItems: [{ lineItemId: 1, gtin13: GTIN, quantityDelta: 1, isDelayed: false, conversionFactor: 1, conversionVersion: 1 }],
            }),
        ).rejects.toThrow(/org/);
        expect(await li.receivedInventoryDelta.count({ where: { sourceKey: 'receipt:x4-foreign' } })).toBe(0);
    });

    it('reads a resolved receipt as received with its open backorders, until the last queued line is fulfilled', async () => {
        const { id } = await seedReceipt('x4-backorder');
        const cancelled = await seedReceipt('x4-backorder-cancel');
        expense.fails = false;
        for (const r of [id, cancelled.id]) {
            await receiptService.proceed(r);
            expect(await receiptService.apply(r)).toEqual({ state: 'resolved' });
        }

        expect(await receivingOutcomes(['x4-backorder'])).toEqual(new Map([['x4-backorder', { receiving: 'received', openBackorders: 1 }]]));
        const listed = await receiptService.list(undefined, ['x4-backorder', 'x4-backorder-cancel']);
        expect(listed.map((r) => [r.receiptId, r.openBackorders])).toEqual(
            expect.arrayContaining([['x4-backorder', 1], ['x4-backorder-cancel', 1]]),
        );
        expect((await receiptService.detail(id)).parsedReceipt.openBackorders).toBe(1);

        await li.receiveQueue.updateMany({ where: { orgId: ORG.id, receiptId: 'x4-backorder' }, data: { fulfilledAt: new Date() } });
        await li.receiveQueue.updateMany({
            where: { orgId: ORG.id, receiptId: 'x4-backorder-cancel' },
            data: { cancelledAt: new Date(), cancelledBy: 1, cancelReason: 'Never shipped' },
        });

        expect(await receivingOutcomes(['x4-backorder', 'x4-backorder-cancel'])).toEqual(
            new Map([
                ['x4-backorder', { receiving: 'received', openBackorders: 0 }],
                ['x4-backorder-cancel', { receiving: 'received', openBackorders: 0 }],
            ]),
        );
        expect((await receiptService.detail(id)).parsedReceipt.openBackorders).toBe(0);
    });
});
