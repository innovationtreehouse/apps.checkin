/**
 * @jest-environment node
 */
/**
 * Unit tests for the mirror client. The s-ingest-core Prisma client, its pg adapter
 * and `pg` are mocked — this covers the wiring the reconciler's integration tests
 * don't: that an unconfigured env never opens a pool, that the pool keeps the
 * scale-to-zero settings, and that every read keeps its filters (no test orders,
 * no removed lines) and its result shape.
 *
 * The client caches its pool and Prisma client in module-level singletons, so each
 * case re-imports the module under jest.isolateModules to get fresh ones.
 */
const queryMock = jest.fn();
const poolCtor = jest.fn();
const adapterCtor = jest.fn();
const prismaCtor = jest.fn();

const db = {
    shopOrder: { findMany: jest.fn() },
    shopOrderLine: { findMany: jest.fn() },
    shopBalanceTransaction: { findMany: jest.fn(), count: jest.fn() },
    shopPayout: { findMany: jest.fn(), findFirst: jest.fn() },
    syncRun: { findFirst: jest.fn() },
    $queryRaw: jest.fn(),
};

jest.mock('pg', () => ({
    Pool: jest.fn().mockImplementation((opts: unknown) => {
        poolCtor(opts);
        return { query: queryMock, on: jest.fn() };
    }),
}));
jest.mock('@prisma/adapter-pg', () => ({
    PrismaPg: jest.fn().mockImplementation((pool: unknown) => {
        adapterCtor(pool);
        return { pool };
    }),
}));
jest.mock('@checkin/s-ingest-core/client', () => ({
    PrismaClient: jest.fn().mockImplementation((opts: unknown) => {
        prismaCtor(opts);
        return db;
    }),
}));

type Client = typeof import('../client');

/** Load a fresh copy of the client against the current process.env. */
function freshClient(): Client {
    let mod!: Client;
    jest.isolateModules(() => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        mod = require('../client');
    });
    return mod;
}

// The app's OWN credential pointed at the mirror's database — there is no mirror
// credential. Set through the SHOPIFY_READ_DATABASE_URL override; the
// DATABASE_URL + SHOPIFY_READ_DB derivation has its own tests in config.test.ts.
const MIRROR_URL = 'postgresql://checkin_dev_dml:pw@host:5432/shopify_read_dev';

// Both inputs of the resolved url. SHOPIFY_READ_DB must be cleared too, or an ambient
// value derives a url and the "unwired" cases below can never actually be unwired.
const MIRROR_KEYS = ['SHOPIFY_READ_DATABASE_URL', 'SHOPIFY_READ_DB'] as const;
const prev: Record<string, string | undefined> = {};
for (const k of MIRROR_KEYS) prev[k] = process.env[k];

beforeEach(() => {
    jest.clearAllMocks();
    for (const k of MIRROR_KEYS) delete process.env[k];
    process.env.SHOPIFY_READ_DATABASE_URL = MIRROR_URL;
    db.shopOrder.findMany.mockResolvedValue([]);
    db.shopOrderLine.findMany.mockResolvedValue([]);
    db.shopBalanceTransaction.findMany.mockResolvedValue([]);
    db.shopPayout.findMany.mockResolvedValue([]);
    db.shopPayout.findFirst.mockResolvedValue(null);
    db.syncRun.findFirst.mockResolvedValue(null);
});

afterAll(() => {
    for (const k of MIRROR_KEYS) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k];
    }
});

const whereOf = (mock: jest.Mock, call = 0) => mock.mock.calls[call][0].where;

// Operator injects (HAND_LOADED / TEST_LOADED) must never drive activation, reversal,
// chargeback alerts or the audit's payment basis.
const API_SOURCE = { OR: [{ source: null }, { source: { in: ['BACKFILL', 'INCREMENTAL'] } }] };
const API_SOURCE_SQL = `(o.source IS NULL OR o.source IN ('BACKFILL', 'INCREMENTAL'))`;

describe('wiring', () => {
    it('opens nothing when the mirror is unwired', async () => {
        delete process.env.SHOPIFY_READ_DATABASE_URL;
        const client = freshClient();

        expect(client.isConfigured()).toBe(false);
        expect(await client.latestSyncRun()).toBeNull();
        expect(await client.scheduledReadState()).toBeNull();
        expect(await client.ordersSyncedAfter(null)).toEqual([]);
        expect(await client.mirrorNow()).toBeNull();
        expect(await client.ordersByLegacyIds(['123'])).toEqual([]);
        expect(await client.minRealOrderLegacyId()).toBeNull();
        await expect(client.countSyncRuns()).rejects.toThrow(/not configured/);
        await expect(client.lineVariantStats()).rejects.toThrow(/not configured/);
        // The load-bearing half: an env with no mirror must not connect to anything.
        expect(poolCtor).not.toHaveBeenCalled();
        expect(prismaCtor).not.toHaveBeenCalled();
    });

    it('honours the scale-to-zero pool invariant and names the session', async () => {
        await freshClient().latestSyncRun();

        // min 0 + a fast idle reap is what lets the shared Aurora cluster auto-pause;
        // a pool that holds a connection open would keep it awake forever.
        expect(poolCtor).toHaveBeenCalledTimes(1);
        expect(poolCtor.mock.calls[0][0]).toMatchObject({
            connectionString: MIRROR_URL,
            min: 0,
            max: 3,
            idleTimeoutMillis: 10_000,
            application_name: 'checkin-shopify-read',
        });
    });

    it('builds the Prisma client on that pool, once', async () => {
        const client = freshClient();
        await client.latestSyncRun();
        await client.ordersByLegacyIds(['1']);

        expect(prismaCtor).toHaveBeenCalledTimes(1);
        expect(adapterCtor.mock.calls[0][0]).toEqual(expect.objectContaining({ query: queryMock }));
        expect(prismaCtor.mock.calls[0][0]).toEqual({ adapter: { pool: adapterCtor.mock.calls[0][0] } });
    });
});

describe('latestSyncRun', () => {
    it('reads one run, newest first', async () => {
        const run = {
            status: 'COMPLETED',
            kind: 'INCREMENTAL',
            startedAt: new Date('2026-07-16T09:00:00Z'),
            finishedAt: new Date('2026-07-16T09:02:00Z'),
            counts: { orders: 12 },
            error: null,
        };
        db.syncRun.findFirst.mockResolvedValue(run);

        expect(await freshClient().latestSyncRun()).toEqual(run);
        expect(db.syncRun.findFirst.mock.calls[0][0].orderBy).toEqual({ startedAt: 'desc' });
    });

    it('skips the retention pass, which is recorded as a run but is not a sync', async () => {
        await freshClient().latestSyncRun();
        expect(db.syncRun.findFirst.mock.calls[0][0].where).toEqual({ objectScope: { not: 'retention' } });
    });
});

describe('syncStatus', () => {
    type Where = { kind: unknown; status: unknown; finishedAt?: unknown; startedAt?: unknown };
    const isRunning = (where: Where) => where.status === 'RUNNING';
    const at = (iso: string) => new Date(iso);
    const daily = { status: 'FAILED', kind: 'INCREMENTAL', startedAt: at('2026-11-23T06:00:00Z'), finishedAt: at('2026-11-23T06:05:00Z'), counts: null, error: 'boom' };
    const repair = { status: 'COMPLETED', kind: 'ADMIN', startedAt: at('2026-11-23T08:00:00Z'), finishedAt: at('2026-11-23T08:10:00Z'), counts: null, error: null };

    it('reads the latest finished daily read, then only a repair that finished after it', async () => {
        db.syncRun.findFirst.mockImplementation(async ({ where }: { where: Where }) => (isRunning(where) ? null : where.kind === 'INCREMENTAL' ? daily : repair));

        expect(await freshClient().syncStatus()).toEqual({ scheduled: daily, running: null, laterRepair: repair });
        const [scheduled, later] = db.syncRun.findFirst.mock.calls.map((c) => c[0]);
        expect(scheduled).toMatchObject({
            where: { kind: 'INCREMENTAL', status: { not: 'RUNNING' }, objectScope: { not: 'retention' } },
            orderBy: { startedAt: 'desc' },
        });
        expect(later).toMatchObject({
            where: { kind: { in: ['ADMIN', 'BACKFILL'] }, status: { not: 'RUNNING' }, objectScope: { not: 'retention' }, finishedAt: { gt: daily.finishedAt } },
            orderBy: { finishedAt: 'desc' },
        });
    });

    it('reports no repair when none finished after the daily read', async () => {
        db.syncRun.findFirst.mockImplementation(async ({ where }: { where: Where }) => (isRunning(where) ? null : where.kind === 'INCREMENTAL' ? daily : null));

        expect(await freshClient().syncStatus()).toEqual({ scheduled: daily, running: null, laterRepair: null });
    });

    it('reports no daily read when none has finished, and any finished repair', async () => {
        db.syncRun.findFirst.mockImplementation(async ({ where }: { where: Where }) => (where.kind === 'INCREMENTAL' ? null : repair));

        expect(await freshClient().syncStatus()).toEqual({ scheduled: null, running: null, laterRepair: repair });
        expect(db.syncRun.findFirst.mock.calls[1][0].where.finishedAt).toEqual({ not: null });
    });

    it('reports a daily read still running after the last finished one, without hiding how that one ended', async () => {
        const inFlight = { status: 'RUNNING', kind: 'INCREMENTAL', startedAt: at('2026-11-24T06:00:00Z'), finishedAt: null, counts: null, error: null };
        db.syncRun.findFirst.mockImplementation(async ({ where }: { where: Where }) => (isRunning(where) ? inFlight : where.kind === 'INCREMENTAL' ? daily : null));

        expect(await freshClient().syncStatus()).toEqual({ scheduled: daily, running: inFlight, laterRepair: null });
        const runningQuery = db.syncRun.findFirst.mock.calls.map((c) => c[0]).find((q) => isRunning(q.where));
        expect(runningQuery).toMatchObject({
            where: { kind: 'INCREMENTAL', status: 'RUNNING', objectScope: { not: 'retention' }, startedAt: { gt: daily.startedAt } },
            orderBy: { startedAt: 'desc' },
        });
    });

    it('reports a running daily read when none has finished yet', async () => {
        const inFlight = { status: 'RUNNING', kind: 'INCREMENTAL', startedAt: at('2026-11-24T06:00:00Z'), finishedAt: null, counts: null, error: null };
        db.syncRun.findFirst.mockImplementation(async ({ where }: { where: Where }) => (isRunning(where) ? inFlight : null));

        expect(await freshClient().syncStatus()).toEqual({ scheduled: null, running: inFlight, laterRepair: null });
        const runningQuery = db.syncRun.findFirst.mock.calls.map((c) => c[0]).find((q) => isRunning(q.where));
        expect(runningQuery.where).not.toHaveProperty('startedAt');
    });
});

describe('scheduledReadState', () => {
    it('reads only scheduled INCREMENTAL runs, so a replay, reset or backfill is not the daily read', async () => {
        const finishedAt = new Date('2026-11-23T06:05:00Z');
        db.syncRun.findFirst.mockImplementation(async ({ where }: { where: { status: unknown } }) =>
            where.status === 'COMPLETED' ? { finishedAt } : { status: 'FAILED', error: 'Shopify GraphQL error: Access denied' });

        expect(await freshClient().scheduledReadState())
            .toEqual({ latestStatus: 'FAILED', latestError: 'Shopify GraphQL error: Access denied', lastCompletedAt: finishedAt });
        const [latest, completed] = db.syncRun.findFirst.mock.calls.map((c) => c[0]);
        expect(latest).toMatchObject({ where: { kind: 'INCREMENTAL', status: { not: 'RUNNING' } }, orderBy: { startedAt: 'desc' } });
        expect(completed).toMatchObject({ where: { kind: 'INCREMENTAL', status: 'COMPLETED' }, orderBy: { finishedAt: 'desc' } });
    });

    it('reads a reader with no finished scheduled run as never read', async () => {
        db.syncRun.findFirst.mockResolvedValue(null);
        expect(await freshClient().scheduledReadState()).toEqual({ latestStatus: null, latestError: null, lastCompletedAt: null });
    });
});

describe('countSyncRuns (the diagnose route\'s probe)', () => {
    it('returns the run count from the pool', async () => {
        queryMock.mockResolvedValue({ rows: [{ runs: 3 }] });
        expect(await freshClient().countSyncRuns()).toBe(3);
        expect(queryMock.mock.calls[0][0]).toContain('FROM sync_run');
    });

    it('lets pg errors escape untouched — the caller owns the code→verdict mapping', async () => {
        const err = Object.assign(new Error('permission denied for table sync_run'), { code: '42501' });
        queryMock.mockRejectedValue(err);
        await expect(freshClient().countSyncRuns()).rejects.toBe(err);
    });
});

describe('order reads', () => {
    const row = {
        shopifyGid: 'gid://shopify/Order/1',
        legacyId: '1',
        customerEmail: 'a@example.com',
        financialStatus: 'PAID',
        totalCents: 100,
        subtotalCents: 100,
        totalRefundedCents: 0,
        discountCents: 0,
        discountCodes: [],
        cancelledAt: null,
        updatedAt: new Date('2026-07-01T00:00:00Z'),
        lastSyncedAt: new Date('2026-07-01T00:05:00Z'),
        noteAttributes: [{ key: 'Program_ID', value: '7' }, { key: 'Odd', value: 5 }, 'junk'],
    };

    it('maps a row to MirrorOrder and keeps well-formed cart attributes', async () => {
        db.shopOrder.findMany.mockResolvedValue([row]);
        const [o] = await freshClient().ordersByLegacyIds(['1']);

        expect(o.orderGid).toBe('gid://shopify/Order/1');
        expect(o).not.toHaveProperty('shopifyGid');
        expect(o.noteAttributes).toEqual([{ key: 'Program_ID', value: '7' }, { key: 'Odd', value: null }]);
        expect(freshClient().orderAttr(o, 'Program_ID')).toBe('7');
    });

    it('a null note_attributes stays null', async () => {
        db.shopOrder.findMany.mockResolvedValue([{ ...row, noteAttributes: null }]);
        expect((await freshClient().ordersByLegacyIds(['1']))[0].noteAttributes).toBeNull();
    });

    it('ordersSyncedAfter skips test and injected orders and reads past the cursor by sync stamp then GID', async () => {
        const syncedAt = new Date('2026-07-01T00:00:00Z');
        await freshClient().ordersSyncedAfter({ syncedAt, orderGid: 'gid://shopify/Order/5' }, 50);
        const args = db.shopOrder.findMany.mock.calls[0][0];

        expect(args.where).toEqual({
            test: false,
            AND: [
                API_SOURCE,
                { OR: [{ lastSyncedAt: { gt: syncedAt } }, { lastSyncedAt: syncedAt, shopifyGid: { gt: 'gid://shopify/Order/5' } }] },
            ],
        });
        expect(args.orderBy).toEqual([{ lastSyncedAt: 'asc' }, { shopifyGid: 'asc' }]);
        expect(args.take).toBe(50);
    });

    it('ordersSyncedAfter(null) reads from the beginning', async () => {
        await freshClient().ordersSyncedAfter(null);
        expect(whereOf(db.shopOrder.findMany)).toEqual({ test: false, AND: [API_SOURCE, {}] });
    });

    it("mirrorNow reads the mirror database's clock", async () => {
        const now = new Date('2026-11-24T12:00:00Z');
        db.$queryRaw.mockResolvedValue([{ now }]);
        expect(await freshClient().mirrorNow()).toBe(now);
    });

    it('ordersByLegacyIds ignores test and injected orders and short-circuits an empty list', async () => {
        const client = freshClient();
        expect(await client.ordersByLegacyIds([])).toEqual([]);
        expect(db.shopOrder.findMany).not.toHaveBeenCalled();

        await client.ordersByLegacyIds(['123']);
        expect(whereOf(db.shopOrder.findMany)).toEqual({ test: false, ...API_SOURCE, legacyId: { in: ['123'] } });
    });

    it('orderLines carries a line\'s unit price, and reads a stored 0 as no price', async () => {
        db.shopOrderLine.findMany.mockResolvedValue([
            { variantLegacyId: '9', quantity: 1, currentQuantity: 1, priceCents: 7500 },
            { variantLegacyId: '8', quantity: 1, currentQuantity: 1, priceCents: 0 },
        ]);
        expect(await freshClient().orderLines('gid://shopify/Order/1')).toEqual([
            { variantId: '9', quantity: 1, currentQuantity: 1, unitPriceCents: 7500 },
            { variantId: '8', quantity: 1, currentQuantity: 1 },
        ]);
    });

    it('orderLines drops removed and variant-less lines', async () => {
        db.shopOrderLine.findMany.mockResolvedValue([{ variantLegacyId: '9', quantity: 2, currentQuantity: 1 }]);
        expect(await freshClient().orderLines('gid://shopify/Order/1')).toEqual([{ variantId: '9', quantity: 2, currentQuantity: 1 }]);
        expect(whereOf(db.shopOrderLine.findMany)).toEqual({ orderGid: 'gid://shopify/Order/1', variantLegacyId: { not: null }, removed: false });
    });

    it('orderLines falls back to the original quantity for a row synced before current_quantity', async () => {
        db.shopOrderLine.findMany.mockResolvedValue([{ variantLegacyId: '9', quantity: 2, currentQuantity: null }]);
        expect(await freshClient().orderLines('gid://shopify/Order/1')).toEqual([{ variantId: '9', quantity: 2, currentQuantity: 2 }]);
    });

    it('orderLineVariantIds reads distinct non-null variants', async () => {
        db.shopOrderLine.findMany.mockResolvedValue([{ variantLegacyId: '9' }, { variantLegacyId: '8' }]);
        expect(await freshClient().orderLineVariantIds('g')).toEqual(['9', '8']);
        expect(db.shopOrderLine.findMany.mock.calls[0][0].distinct).toEqual(['variantLegacyId']);
    });

    it('orderDisputeCounts counts API-synced disputes on real, API-synced orders only', async () => {
        db.shopBalanceTransaction.findMany.mockResolvedValue([
            { orderGid: 'g1', type: 'DISPUTE_WITHDRAWAL', amountCents: -5000 },
            { orderGid: 'g1', type: 'DISPUTE_WITHDRAWAL', amountCents: -1000 },
            { orderGid: 'g2', type: 'DISPUTE_WITHDRAWAL', amountCents: -5000 },
        ]);
        db.shopOrder.findMany.mockResolvedValue([{ shopifyGid: 'g1' }]);

        expect(await freshClient().orderDisputeCounts(['g1', 'g2', 'g3'])).toEqual(new Map([['g1', 2]]));
        expect(whereOf(db.shopBalanceTransaction.findMany).AND).toEqual([API_SOURCE]);
        expect(whereOf(db.shopBalanceTransaction.findMany).type).toEqual({
            in: ['DISPUTE_WITHDRAWAL', 'DISPUTE_REVERSAL', 'CHARGEBACK_HOLD', 'CHARGEBACK_HOLD_RELEASE'],
        });
        expect(whereOf(db.shopOrder.findMany)).toEqual({ test: false, ...API_SOURCE, shopifyGid: { in: ['g1', 'g2'] } });
    });

    it('orderDisputeCounts leaves out a won dispute and keeps open, partly returned and held ones', async () => {
        db.shopBalanceTransaction.findMany.mockResolvedValue([
            // won: withdrawn and returned in full, hold released
            { orderGid: 'won', type: 'DISPUTE_WITHDRAWAL', amountCents: -5000 },
            { orderGid: 'won', type: 'CHARGEBACK_HOLD', amountCents: 0 },
            { orderGid: 'won', type: 'DISPUTE_REVERSAL', amountCents: 5000 },
            { orderGid: 'won', type: 'CHARGEBACK_HOLD_RELEASE', amountCents: 0 },
            { orderGid: 'open', type: 'DISPUTE_WITHDRAWAL', amountCents: -5000 },
            { orderGid: 'partial', type: 'DISPUTE_WITHDRAWAL', amountCents: -5000 },
            { orderGid: 'partial', type: 'DISPUTE_REVERSAL', amountCents: 2000 },
            { orderGid: 'held', type: 'CHARGEBACK_HOLD', amountCents: -5000 },
            // returned in full, but the hold is not yet released
            { orderGid: 'unreleased', type: 'DISPUTE_WITHDRAWAL', amountCents: -5000 },
            { orderGid: 'unreleased', type: 'DISPUTE_REVERSAL', amountCents: 5000 },
            { orderGid: 'unreleased', type: 'CHARGEBACK_HOLD', amountCents: 0 },
        ]);
        db.shopOrder.findMany.mockResolvedValue(['won', 'open', 'partial', 'held', 'unreleased'].map((shopifyGid) => ({ shopifyGid })));

        expect(await freshClient().orderDisputeCounts(['won', 'open', 'partial', 'held', 'unreleased'])).toEqual(
            new Map([['open', 1], ['partial', 1], ['held', 1], ['unreleased', 1]]),
        );
    });

    it('orderDisputeCounts returns no orders when every dispute was won', async () => {
        db.shopBalanceTransaction.findMany.mockResolvedValue([
            { orderGid: 'won', type: 'DISPUTE_WITHDRAWAL', amountCents: -5000 },
            { orderGid: 'won', type: 'DISPUTE_REVERSAL', amountCents: 5000 },
        ]);

        expect(await freshClient().orderDisputeCounts(['won'])).toEqual(new Map());
        expect(db.shopOrder.findMany).not.toHaveBeenCalled();
    });

    it('orderDisputesReturned is true only once a return is synced and nothing is outstanding', async () => {
        db.shopBalanceTransaction.count.mockResolvedValue(0);
        expect(await freshClient().orderDisputesReturned('g')).toBe(false);

        db.shopBalanceTransaction.count.mockResolvedValue(1);
        db.shopBalanceTransaction.findMany.mockResolvedValue([
            { orderGid: 'g', type: 'DISPUTE_WITHDRAWAL', amountCents: -5000 },
            { orderGid: 'g', type: 'DISPUTE_REVERSAL', amountCents: 2000 },
        ]);
        db.shopOrder.findMany.mockResolvedValue([{ shopifyGid: 'g' }]);
        expect(await freshClient().orderDisputesReturned('g')).toBe(false);

        db.shopBalanceTransaction.findMany.mockResolvedValue([
            { orderGid: 'g', type: 'DISPUTE_WITHDRAWAL', amountCents: -5000 },
            { orderGid: 'g', type: 'DISPUTE_REVERSAL', amountCents: 5000 },
        ]);
        expect(await freshClient().orderDisputesReturned('g')).toBe(true);
        expect(whereOf(db.shopBalanceTransaction.count)).toEqual({ orderGid: 'g', AND: [API_SOURCE], type: { in: ['DISPUTE_REVERSAL', 'CHARGEBACK_HOLD_RELEASE'] } });
    });
});

describe('match-audit reads', () => {
    it('ordersForVariants joins live lines to real orders and lists the matched variants', async () => {
        db.shopOrderLine.findMany.mockResolvedValue([
            { orderGid: 'g1', variantLegacyId: '222' },
            { orderGid: 'g1', variantLegacyId: '111' },
            { orderGid: 'g2', variantLegacyId: '111' },
        ]);
        db.shopOrder.findMany.mockResolvedValue([{ shopifyGid: 'g1', legacyId: '1', name: '#1', discountCodes: [] }]);

        expect(await freshClient().ordersForVariants(['111', '222'])).toEqual([
            { legacyId: '1', name: '#1', discountCodes: [], matchedVariantIds: ['111', '222'] },
        ]);
        expect(whereOf(db.shopOrderLine.findMany)).toEqual({ removed: false, variantLegacyId: { in: ['111', '222'] } });
        const orderArgs = db.shopOrder.findMany.mock.calls[0][0];
        expect(orderArgs.where).toEqual({ test: false, ...API_SOURCE, shopifyGid: { in: ['g1', 'g2'] } });
        expect(orderArgs.orderBy).toEqual({ legacyId: { sort: 'asc', nulls: 'last' } });
        expect(orderArgs.select.discountCodes).toBe(true);
    });

    it('ordersForVariants short-circuits on an empty variant set without querying', async () => {
        expect(await freshClient().ordersForVariants([])).toEqual([]);
        expect(db.shopOrderLine.findMany).not.toHaveBeenCalled();
    });

    it('lineVariantStats counts only live lines of real (non-test) orders', async () => {
        db.$queryRaw.mockResolvedValue([{ lines: 5, withVariant: 2 }]);
        expect(await freshClient().lineVariantStats()).toEqual({ lines: 5, withVariant: 2 });
        const sql = (db.$queryRaw.mock.calls[0][0] as string[]).join('?').replace(/\s+/g, ' ');
        // Same test-order rule as ordersForVariants: test lines must not count as
        // variant coverage, or they'd mask an unbackfilled real mirror.
        expect(sql).toContain('JOIN shop_order');
        expect(sql).toContain('l.removed = false AND o.test = false');
        expect(sql).toContain(API_SOURCE_SQL);
    });

    it('orderLegacyIdsPresent returns the found ids as a set, ignoring test orders', async () => {
        db.shopOrder.findMany.mockResolvedValue([{ legacyId: '900' }]);
        expect(await freshClient().orderLegacyIdsPresent(['900', '901'])).toEqual(new Set(['900']));
        expect(whereOf(db.shopOrder.findMany)).toEqual({ test: false, ...API_SOURCE, legacyId: { in: ['900', '901'] } });
    });

    it('minRealOrderLegacyId returns the mirror low-water mark', async () => {
        db.$queryRaw.mockResolvedValue([{ minLegacyId: '4200' }]);
        expect(await freshClient().minRealOrderLegacyId()).toBe(BigInt(4200));
        const sql = (db.$queryRaw.mock.calls[0][0] as string[]).join('?');
        expect(sql).toContain('min(legacy_id::bigint)');
        expect(sql).toContain('test = false');
        expect(sql).toContain(API_SOURCE_SQL);
        // Guards the ::bigint cast against a non-numeric legacy_id, which would
        // otherwise throw for the whole aggregate and 500 the audit.
        expect(sql).toContain(`legacy_id ~ '^[0-9]+$'`);
    });

    it('minRealOrderLegacyId returns null for an empty mirror', async () => {
        db.$queryRaw.mockResolvedValue([{ minLegacyId: null }]);
        expect(await freshClient().minRealOrderLegacyId()).toBeNull();
    });
});

describe('income reads', () => {
    const NOT_TEST_LOADED = { OR: [{ source: null }, { source: { not: 'TEST_LOADED' } }] };
    const issuedAt = new Date('2026-07-01T00:00:00Z');
    const payout = { payoutGid: 'p1', issuedAt, status: 'PAID', netCents: 900, currency: 'USD', source: 'INCREMENTAL' };

    it('incomePaidPayoutsSince reads dated paid payouts that are not test-loaded, oldest first', async () => {
        db.shopPayout.findMany.mockResolvedValue([payout]);
        expect(await freshClient().incomePaidPayoutsSince(issuedAt)).toEqual([payout]);
        const args = db.shopPayout.findMany.mock.calls[0][0];
        expect(args.where).toEqual({ status: { equals: 'PAID', mode: 'insensitive' }, issuedAt: { not: null, gte: issuedAt }, ...NOT_TEST_LOADED });
        expect(args.orderBy).toEqual([{ issuedAt: 'asc' }, { payoutGid: 'asc' }]);
    });

    it('incomePayout returns the payout, or null when absent', async () => {
        const client = freshClient();
        expect(await client.incomePayout('p1')).toBeNull();
        db.shopPayout.findFirst.mockResolvedValue(payout);
        expect(await client.incomePayout('p1')).toEqual(payout);
        expect(whereOf(db.shopPayout.findFirst)).toEqual({ payoutGid: 'p1', issuedAt: { not: null }, ...NOT_TEST_LOADED });
    });

    it('incomePayoutTransactions attaches each order name and keeps orderless rows', async () => {
        db.shopBalanceTransaction.findMany.mockResolvedValue([
            { txnGid: 't1', type: 'CHARGE', orderGid: 'g1', amountCents: 1000, feeCents: 100, netCents: 900, source: null },
            { txnGid: 't2', type: 'PAYOUT_FEE', orderGid: null, amountCents: -5, feeCents: 0, netCents: -5, source: null },
        ]);
        db.shopOrder.findMany.mockResolvedValue([{ shopifyGid: 'g1', name: '#1001' }]);

        const rows = await freshClient().incomePayoutTransactions('p1');
        expect(rows.map((r) => [r.txnGid, r.orderName])).toEqual([['t1', '#1001'], ['t2', null]]);
        const args = db.shopBalanceTransaction.findMany.mock.calls[0][0];
        expect(args.where).toEqual({ payoutGid: 'p1', ...NOT_TEST_LOADED });
        expect(args.orderBy).toEqual([{ transactionDate: { sort: 'asc', nulls: 'last' } }, { txnGid: 'asc' }]);
    });

    it('incomeOrderLines reads live lines in order and names the variant id', async () => {
        db.shopOrderLine.findMany.mockResolvedValue([
            { orderGid: 'g1', variantLegacyId: '111', title: 'Membership Fee', sku: null, quantity: 1, currentQuantity: null, priceCents: 5000, discountCents: 0 },
            { orderGid: 'g1', variantLegacyId: '222', title: 'Class Seat', sku: null, quantity: 3, currentQuantity: 2, priceCents: 2500, discountCents: 0 },
        ]);
        expect(await freshClient().incomeOrderLines(['g1'])).toEqual([
            { orderGid: 'g1', variantId: '111', title: 'Membership Fee', sku: null, quantity: 1, currentQuantity: 1, priceCents: 5000, discountCents: 0 },
            { orderGid: 'g1', variantId: '222', title: 'Class Seat', sku: null, quantity: 3, currentQuantity: 2, priceCents: 2500, discountCents: 0 },
        ]);
        const args = db.shopOrderLine.findMany.mock.calls[0][0];
        expect(args.where).toEqual({ orderGid: { in: ['g1'] }, removed: false });
        expect(args.orderBy).toEqual([{ orderGid: 'asc' }, { lineGid: 'asc' }]);
    });

    it('incomeOrderSubtotals selects only the gid and subtotal, never a customer column', async () => {
        db.shopOrder.findMany.mockResolvedValue([{ shopifyGid: 'g1', subtotalCents: 5000 }]);
        expect(await freshClient().incomeOrderSubtotals(['g1'])).toEqual([{ orderGid: 'g1', subtotalCents: 5000 }]);
        const args = db.shopOrder.findMany.mock.calls[0][0];
        expect(args.where).toEqual({ shopifyGid: { in: ['g1'] } });
        expect(args.select).toEqual({ shopifyGid: true, subtotalCents: true });
    });

    it('incomeItemsSeen skips test orders and test-loaded rows', async () => {
        db.$queryRaw.mockResolvedValue([]);
        await freshClient().incomeItemsSeen();
        const sql = (db.$queryRaw.mock.calls[0][0] as string[]).join('?');
        expect(sql).toContain('o.test = false');
        expect(sql).toContain(`o.source IS DISTINCT FROM 'TEST_LOADED'`);
    });

    describe('unpaidPayoutsPastRereadWindow', () => {
        const NOW = new Date('2026-11-23T12:00:00Z');
        const daysAgo = (d: number) => new Date(NOW.getTime() - d * 24 * 3600_000);
        const row = (gid: string, days: number, status: string | null, source: string | null = 'INCREMENTAL') =>
            ({ payoutGid: gid, issuedAt: daysAgo(days), status, netCents: 100, currency: 'USD', source });

        type Value = Date | string | number | null;
        type Where = Record<string, unknown>;
        // SQL's three-valued logic over the operators the read uses: a comparison with NULL is unknown (null).
        const field = (value: Value, cond: unknown): boolean | null => {
            if (cond === null) return value === null;
            if (typeof cond !== 'object') return value === null ? null : value === cond;
            const c = cond as { not?: unknown; lt?: Date; equals?: string; mode?: string };
            if (c.not === null && value === null) return false;
            if (value === null) return c.not === null ? true : null;
            if (c.lt && !(value instanceof Date && value < c.lt)) return false;
            if (c.equals !== undefined) return c.mode === 'insensitive' ? String(value).toLowerCase() === c.equals.toLowerCase() : value === c.equals;
            if (typeof c.not === 'string') return value !== c.not;
            return true;
        };
        const and = (vs: (boolean | null)[]) => (vs.includes(false) ? false : vs.includes(null) ? null : true);
        const or = (vs: (boolean | null)[]) => (vs.includes(true) ? true : vs.includes(null) ? null : false);
        const matches = (r: Record<string, Value>, where: Where): boolean | null =>
            and(Object.entries(where).map(([k, v]) => {
                if (k === 'AND') return and((v as Where[]).map((w) => matches(r, w)));
                if (k === 'OR') return or((v as Where[]).map((w) => matches(r, w)));
                if (k === 'NOT') {
                    const inner = or((v as Where[]).map((w) => matches(r, w)));
                    return inner === null ? null : !inner;
                }
                return field(r[k], v);
            }));
        const listed = async (rows: ReturnType<typeof row>[]) => {
            db.shopPayout.findMany.mockImplementation(async ({ where }: { where: Where }) => rows.filter((r) => matches(r, where) === true));
            return (await freshClient().unpaidPayoutsPastRereadWindow(NOW)).map((p) => p.payoutGid);
        };

        it('lists a payout not paid 31 days after issue, and not one at 29 days', async () => {
            expect(await listed([row('old', 31, 'IN_TRANSIT'), row('recent', 29, 'IN_TRANSIT')])).toEqual(['old']);
        });

        it('does not list a paid payout', async () => {
            expect(await listed([row('paid', 31, 'PAID'), row('lower', 31, 'paid')])).toEqual([]);
        });

        it('does not list a failed or cancelled payout, whose status is final at the store', async () => {
            expect(await listed([row('failed', 31, 'FAILED'), row('cancelled', 31, 'CANCELED')])).toEqual([]);
        });

        it('lists a scheduled payout and one with no status', async () => {
            expect(await listed([row('scheduled', 40, 'SCHEDULED'), row('none', 35, null)])).toEqual(['scheduled', 'none']);
        });

        it('ignores test-loaded rows and keeps hand-loaded and unstamped ones, as income does', async () => {
            expect(await listed([row('test', 31, 'IN_TRANSIT', 'TEST_LOADED'), row('hand', 31, 'IN_TRANSIT', 'HAND_LOADED'), row('unstamped', 31, 'IN_TRANSIT', null)])).toEqual(['hand', 'unstamped']);
        });

        it('cuts off at exactly the reader\'s re-read window, oldest first', async () => {
            await listed([]);
            const args = db.shopPayout.findMany.mock.calls[0][0];
            expect(args.where.issuedAt).toEqual({ not: null, lt: daysAgo(30) });
            expect(args.orderBy).toEqual([{ issuedAt: 'asc' }, { payoutGid: 'asc' }]);
        });

        it('reads nothing when the mirror is unwired', async () => {
            delete process.env.SHOPIFY_READ_DATABASE_URL;
            expect(await freshClient().unpaidPayoutsPastRereadWindow(NOW)).toEqual([]);
            expect(poolCtor).not.toHaveBeenCalled();
        });
    });

    it('no income read opens anything when the mirror is unwired', async () => {
        delete process.env.SHOPIFY_READ_DATABASE_URL;
        const client = freshClient();
        expect(await client.incomePaidPayoutsSince(issuedAt)).toEqual([]);
        expect(await client.incomePayout('p1')).toBeNull();
        expect(await client.incomeOrderLines(['g1'])).toEqual([]);
        expect(await client.incomeOrderSubtotals(['g1'])).toEqual([]);
        expect(poolCtor).not.toHaveBeenCalled();
    });
});
