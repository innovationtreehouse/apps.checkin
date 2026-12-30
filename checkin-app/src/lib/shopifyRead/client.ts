import { Pool } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import type { PrismaClient, Prisma } from "@checkin/s-ingest-core/client";
import { config } from "@/lib/config";
import { logger } from "@/lib/logger";
import { sameAddress } from "@/lib/prismaEmailNormalize";

/**
 * Read-only bridge to the s-read `shopify_read` Postgres — the mirror the
 * s-read-function keeps of Shopify orders/refunds/payouts/balance-transactions.
 * The reconciler (lib/finance/reconcile/) reads it to align Shopify order truth
 * with membership/program truth.
 *
 * Reads go through @checkin/s-ingest-core's Prisma client, so rows come back in
 * the camelCase model shapes the security layer classifies (security/generated/
 * shopify-read-classifications.ts). The mirror's own DDL owner (s-read) migrates
 * it; we only ever read.
 *
 * Note `shopify_read_<env>` lives on the SAME Aurora cluster as `checkin_<env>`
 * (isolated by database + role, not by cluster), so this pool is bound by the same
 * scale-to-zero invariant as lib/prisma.ts — see getPool below.
 *
 * Reads are SELECT-only by GRANT, not by convention: in a deployed env the app
 * connects with its OWN database-url credential, whose DML role is a member of the
 * mirror's SELECT-only NOLOGIN grant-holder (infra modules/s-read/init.sql) — there
 * is no separate mirror credential to hold or rotate. See config.shopifyReadDatabaseUrl()
 * for how the URL is derived (DATABASE_URL + SHOPIFY_READ_DB). Not wired →
 * isConfigured() is false and the reconciler no-ops, so an env without the mirror
 * runs no reconciliation rather than crashing.
 *
 * The reconciler and match-audit reads are API-only (see apiSource below); the income
 * reads at the end of this file keep hand-loaded history and select `source` themselves.
 *
 * Timestamps: s-read's columns are `timestamp WITHOUT time zone` holding UTC, which
 * is how Prisma reads and writes every DateTime, so the reads need no zone handling.
 *
 * ponytail: no store_id filter — each env has its own `shopify_read_<env>` DB with
 * exactly one store, so filtering would only risk a myshopify-vs-storefront domain
 * mismatch. Add a store filter if a single mirror DB ever holds multiple stores.
 */

let pool: Pool | null = null;
let client: PrismaClient | null = null;

function getPool(url: string): Pool {
    if (!pool) {
        pool = new Pool({
            connectionString: url,
            max: 3,
            connectionTimeoutMillis: 10_000,
            // Scale-to-zero invariant (same rule as lib/prisma.ts):
            // idle connections MUST be reaped and `min` MUST stay 0, or this pool
            // alone keeps the shared Aurora cluster from ever auto-pausing — it
            // pauses only after ~5 minutes with zero connections and zero queries.
            // Reaped fast (10s) rather than prisma.ts's 60s: that 60s buys warmth
            // across a USER's click-to-click gaps, and this pool has no user — it
            // serves one daily batch (api/cron/reconcile-shopify) and should let go
            // as soon as the run ends. No keepAlive: it exists to detect dead peers
            // on long-held connections, and nothing here holds one.
            idleTimeoutMillis: 10_000,
            min: 0,
            // Mirror reads run under checkin's OWN role (membership in the mirror's
            // NOLOGIN grant-holder — no separate credential), so name the session:
            // it's what tells these apart from app queries in pg_stat_activity.
            application_name: "checkin-shopify-read",
        });
        pool.on("error", (e) => logger.error("shopify_read pool error:", e));
    }
    return pool;
}

/**
 * The mirror client, or null when the mirror isn't wired. The generated client is
 * imported on first use, so loading this module (the reconciler, the routes, their
 * tests) never loads it.
 */
async function getClient(): Promise<PrismaClient | null> {
    const url = config.shopifyReadDatabaseUrl();
    if (!url) return null;
    if (!client) {
        const { PrismaClient } = await import("@checkin/s-ingest-core/client");
        client = new PrismaClient({ adapter: new PrismaPg(getPool(url)) });
    }
    return client;
}

/** Closes the cached mirror client and its pool; the next read opens fresh ones. */
export async function disconnectMirror(): Promise<void> {
    const [openClient, openPool] = [client, pool];
    client = null;
    pool = null;
    await openClient?.$disconnect();
    await openPool?.end();
}

export function isConfigured(): boolean {
    return !!config.shopifyReadDatabaseUrl();
}

/** A row of `shop_order` — only the columns the reconciler needs. */
export interface MirrorOrder {
    /** Shopify order GID, e.g. gid://shopify/Order/123. */
    orderGid: string;
    /** Numeric order id — joins to OrgMembershipProcess/ProgramParticipant.shopifyOrderId. */
    legacyId: string | null;
    /** Shopify order name, e.g. "#1042" — what the board sees in Shopify admin. */
    name: string | null;
    customerEmail: string | null;
    /** Shopify displayFinancialStatus, verbatim (uppercase): PAID, REFUNDED, … */
    financialStatus: string | null;
    totalCents: number;
    subtotalCents: number;
    totalRefundedCents: number;
    /** Coupon amount Shopify took off the order. Added back to
     * reconstruct the gross figure when amount-gating a couponed order. */
    discountCents: number;
    /**
     * Coupon codes applied at checkout, mirrored from Shopify. Empty [] for orders
     * synced before code mirroring (until a backfill re-pull) AND for genuinely
     * un-couponed orders — absence is not distinguishable, so treat non-empty as
     * "a coupon explains a sub-fee total", never empty as "definitely no coupon".
     */
    discountCodes: string[];
    cancelledAt: Date | null;
    /** When Shopify processed the order; a membership line without its own year row sells the live year at this moment. */
    processedAt: Date | null;
    updatedAt: Date | null;
    /** When the mirror last wrote this row; the reconciler's cursor reads by it. */
    lastSyncedAt: Date;
    /**
     * The cart attributes we set on the checkout link (Membership_Process_ID,
     * CheckMeIn_Account_ID, Program_ID), mirrored from Shopify. Null for orders
     * synced before attribute mirroring — callers must handle absence.
     */
    noteAttributes: { key: string; value: string | null }[] | null;
}

const ORDER_SELECT = {
    shopifyGid: true,
    legacyId: true,
    name: true,
    customerEmail: true,
    financialStatus: true,
    totalCents: true,
    subtotalCents: true,
    totalRefundedCents: true,
    discountCents: true,
    discountCodes: true,
    cancelledAt: true,
    processedAt: true,
    updatedAt: true,
    lastSyncedAt: true,
    noteAttributes: true,
} as const;

type OrderRow = Prisma.ShopOrderGetPayload<{ select: typeof ORDER_SELECT }>;

function noteAttributesOf(v: Prisma.JsonValue | null): MirrorOrder["noteAttributes"] {
    if (!Array.isArray(v)) return null;
    return v.flatMap((a) =>
        a !== null && typeof a === "object" && !Array.isArray(a) && typeof a.key === "string"
            ? [{ key: a.key, value: typeof a.value === "string" ? a.value : null }]
            : [],
    );
}

function toMirrorOrder({ shopifyGid, noteAttributes, ...rest }: OrderRow): MirrorOrder {
    return { orderGid: shopifyGid, ...rest, noteAttributes: noteAttributesOf(noteAttributes) };
}

/**
 * Rows Shopify's API wrote (BACKFILL / INCREMENTAL), excluding operator injects
 * (HAND_LOADED / TEST_LOADED): membership/program reconcile and the match audit act
 * only on what Shopify itself reports. A null source counts as API — s-read stamps
 * every write and backfilled existing rows, so a null is a row the previous sync
 * revision wrote while the column deployed. The two raw-SQL reads inline the same
 * predicate on the `shop_order o` alias.
 */
function apiSource() {
    return { OR: [{ source: null }, { source: { in: ["BACKFILL", "INCREMENTAL"] as ("BACKFILL" | "INCREMENTAL")[] } }] };
}

/** Read one cart attribute off a mirrored order. Null when absent. */
export function orderAttr(o: Pick<MirrorOrder, "noteAttributes">, key: string): string | null {
    return o.noteAttributes?.find((a) => a.key === key)?.value ?? null;
}

/** A position in the reconciler's read order: one order's sync stamp and GID. */
export interface MirrorCursor {
    syncedAt: Date;
    orderGid: string;
}

/**
 * Orders the mirror wrote after `after`, excluding Shopify test orders and operator
 * injects, ordered by sync stamp then GID so the caller can advance the cursor to the
 * last row it processed. The GID gives rows sharing a stamp a fixed order; the WHERE
 * and ORDER BY compare it under the same collation, so no row falls between batches.
 * `after` null → from the beginning.
 */
export async function ordersSyncedAfter(after: MirrorCursor | null, limit = 1000): Promise<MirrorOrder[]> {
    const db = await getClient();
    if (!db) return [];
    const pastCursor: Prisma.ShopOrderWhereInput = after
        ? { OR: [{ lastSyncedAt: { gt: after.syncedAt } }, { lastSyncedAt: after.syncedAt, shopifyGid: { gt: after.orderGid } }] }
        : {};
    const rows = await db.shopOrder.findMany({
        where: { test: false, AND: [apiSource(), pastCursor] },
        orderBy: [{ lastSyncedAt: "asc" }, { shopifyGid: "asc" }],
        take: limit,
        select: ORDER_SELECT,
    });
    return rows.map(toMirrorOrder);
}

/** The mirror database's clock, or null when the mirror isn't wired. */
export async function mirrorNow(): Promise<Date | null> {
    const db = await getClient();
    if (!db) return null;
    const [row] = await db.$queryRaw<{ now: Date }[]>`SELECT now() AS now`;
    return row.now;
}

/**
 * Look up specific REAL orders by their numeric legacy id (the id the app stored on
 * activation). `test = false`: a test order must never back a reversal or a payment row.
 */
export async function ordersByLegacyIds(legacyIds: string[]): Promise<MirrorOrder[]> {
    if (legacyIds.length === 0) return [];
    const db = await getClient();
    if (!db) return [];
    const rows = await db.shopOrder.findMany({
        where: { test: false, ...apiSource(), legacyId: { in: legacyIds } },
        select: ORDER_SELECT,
    });
    return rows.map(toMirrorOrder);
}

/**
 * Distinct variant legacy ids on one order's lines — the join key checkin owns
 * (MembershipYearVariant/Program shopify*VariantId), mirrored onto shop_order_line.
 * This is the reconciler's replica of the webhook's membership/program-item
 * check ("lines whose variant is one of checkin's known ids"). Lines with a null
 * variant_legacy_id (custom/deleted product, or a row synced before variant mirroring and not
 * yet backfilled) are dropped, so an EMPTY result means the order carries no item checkin sells.
 */
export async function orderLineVariantIds(orderGid: string): Promise<string[]> {
    const db = await getClient();
    if (!db) return [];
    const rows = await db.shopOrderLine.findMany({
        where: { orderGid, variantLegacyId: { not: null } },
        distinct: ["variantLegacyId"],
        select: { variantLegacyId: true },
    });
    return rows.flatMap((r) => (r.variantLegacyId === null ? [] : [r.variantLegacyId]));
}

/** One order's attributable lines with their quantities — the program seat count.
 *  Lines an order edit removed are excluded; they were not paid for. `quantity` is the
 *  original count; `currentQuantity` excludes units an edit or refund took off the line.
 *  `unitPriceCents` is the unit price before discounts, absent where the mirror holds none. */
export async function orderLines(orderGid: string): Promise<{ variantId: string; quantity: number; currentQuantity: number; unitPriceCents?: number }[]> {
    const db = await getClient();
    if (!db) return [];
    const rows = await db.shopOrderLine.findMany({
        where: { orderGid, variantLegacyId: { not: null }, removed: false },
        select: { variantLegacyId: true, quantity: true, currentQuantity: true, priceCents: true },
    });
    return rows.flatMap((r) =>
        // ponytail: the price column defaults to 0, so 0 reads as unknown rather than as a free seat.
        r.variantLegacyId === null ? [] : [{ variantId: r.variantLegacyId, quantity: r.quantity, currentQuantity: r.currentQuantity ?? r.quantity, ...(r.priceCents && { unitPriceCents: r.priceCents }) }],
    );
}

/** The `sync_run` columns the board needs to judge how fresh the mirror is. */
export interface MirrorSyncRun {
    /**
     * RUNNING | COMPLETED | FAILED | ABANDONED. ABANDONED is s-read's stale-run
     * reaper relabelling a run whose process was killed (timeout/OOM) — so a dead
     * run never sits as RUNNING forever. Read verbatim; not narrowed to a union,
     * since the mirror's enum is s-read's to extend and an unknown value must
     * surface rather than break the read.
     */
    status: string;
    /** BACKFILL | INCREMENTAL | ADMIN. */
    kind: string;
    startedAt: Date;
    finishedAt: Date | null;
    /** s-read's per-object row counts. Shape is s-read's; passed through untouched. */
    counts: unknown;
    error: string | null;
}

/** s-read's daily retention pass (s-ingest-core RETENTION_SCOPE): recorded as a run, but not a sync. */
const RETENTION_SCOPE = "retention";

/**
 * The most recent sync run, or null when the mirror has never run one (or is
 * unconfigured). Ordered by started_at — s-read stamps it on insert, so it is
 * non-null for every row, unlike finished_at.
 */
export async function latestSyncRun(): Promise<MirrorSyncRun | null> {
    const db = await getClient();
    if (!db) return null;
    return db.syncRun.findFirst({
        where: { objectScope: { not: RETENTION_SCOPE } },
        orderBy: { startedAt: "desc" },
        select: { status: true, kind: true, startedAt: true, finishedAt: true, counts: true, error: true },
    });
}

/** Where the scheduled (INCREMENTAL) reads stand; ADMIN replays and resets and BACKFILL runs are not counted. */
export interface ScheduledReadState {
    /** The status the latest finished scheduled read ended in, or null when none has finished. */
    latestStatus: string | null;
    /** s-read's error text on that latest finished scheduled read, or null when it recorded none. */
    latestError: string | null;
    /** When a scheduled read last completed, or null when none has. */
    lastCompletedAt: Date | null;
}

/** The scheduled reads' state, or null when the mirror is unconfigured. */
export async function scheduledReadState(): Promise<ScheduledReadState | null> {
    const db = await getClient();
    if (!db) return null;
    const [latest, completed] = await Promise.all([
        db.syncRun.findFirst({
            where: { kind: "INCREMENTAL", status: { not: "RUNNING" } },
            orderBy: { startedAt: "desc" },
            select: { status: true, error: true },
        }),
        db.syncRun.findFirst({
            where: { kind: "INCREMENTAL", status: "COMPLETED" },
            orderBy: { finishedAt: "desc" },
            select: { finishedAt: true },
        }),
    ]);
    return { latestStatus: latest?.status ?? null, latestError: latest?.error ?? null, lastCompletedAt: completed?.finishedAt ?? null };
}

const SYNC_RUN_SELECT = { status: true, kind: true, startedAt: true, finishedAt: true, counts: true, error: true } as const;

/** The latest finished daily read, a daily read started after it that is still running, and the latest repair (ADMIN or BACKFILL run) that finished after it. */
export interface MirrorSyncStatus {
    scheduled: MirrorSyncRun | null;
    running: MirrorSyncRun | null;
    laterRepair: MirrorSyncRun | null;
}

/** The daily read, any running one, and any later repair, or null when the mirror is unconfigured. A manual sync is an INCREMENTAL run, so it counts as a daily read. */
export async function syncStatus(): Promise<MirrorSyncStatus | null> {
    const db = await getClient();
    if (!db) return null;
    const scheduled = await db.syncRun.findFirst({
        where: { kind: "INCREMENTAL", status: { not: "RUNNING" }, objectScope: { not: RETENTION_SCOPE } },
        orderBy: { startedAt: "desc" },
        select: SYNC_RUN_SELECT,
    });
    const after = scheduled ? scheduled.finishedAt ?? scheduled.startedAt : null;
    const [laterRepair, running] = await Promise.all([
        db.syncRun.findFirst({
            where: {
                kind: { in: ["ADMIN", "BACKFILL"] },
                status: { not: "RUNNING" },
                objectScope: { not: RETENTION_SCOPE },
                finishedAt: after ? { gt: after } : { not: null },
            },
            orderBy: { finishedAt: "desc" },
            select: SYNC_RUN_SELECT,
        }),
        db.syncRun.findFirst({
            where: {
                kind: "INCREMENTAL",
                status: "RUNNING",
                objectScope: { not: RETENTION_SCOPE },
                ...(scheduled && { startedAt: { gt: scheduled.startedAt } }),
            },
            orderBy: { startedAt: "desc" },
            select: SYNC_RUN_SELECT,
        }),
    ]);
    return { scheduled, running, laterRepair };
}

/**
 * Diagnostic probe: how many sync runs the mirror holds. One round trip whose
 * FAILURE is as informative as its success — the thrown pg error's `code`
 * discriminates every layer between here and the data (network, auth, database
 * missing, table missing, SELECT grant missing), which is why the diagnose route
 * calls this instead of six separate checks. It runs on the pool directly, not the
 * Prisma client, because Prisma rewraps those errors and drops the pg code. Errors
 * are deliberately NOT caught here: the caller owns the code→verdict mapping.
 */
export async function countSyncRuns(): Promise<number> {
    const url = config.shopifyReadDatabaseUrl();
    if (!url) throw new Error("shopify_read mirror is not configured");
    const rows = await getPool(url).query<{ runs: number }>(`SELECT count(*)::int AS runs FROM sync_run`);
    return rows.rows[0].runs;
}

// ── match-audit reads (lib/finance/matchAudit.ts) ────────────────────────────

/**
 * How much of the mirror's line data carries a variant id. Rows synced before
 * s-read carried the variant columns are null until a BACKFILL run repopulates
 * them — the audit reports that state explicitly instead of concluding "no
 * membership orders exist" from a mirror that simply predates the column.
 */
export async function lineVariantStats(): Promise<{ lines: number; withVariant: number }> {
    const db = await getClient();
    if (!db) throw new Error("shopify_read mirror is not configured");
    // Joined to shop_order for the same `test = false` rule as ordersForVariants:
    // lines of test orders must not count as coverage, or a handful of test
    // orders synced post-backfill would mask a still-unbackfilled real mirror.
    const rows = await db.$queryRaw<{ lines: number; withVariant: number }[]>`
        SELECT count(*)::int AS "lines", count(l.variant_legacy_id)::int AS "withVariant"
        FROM shop_order_line l
        JOIN shop_order o ON o.shopify_gid = l.order_gid
        WHERE l.removed = false AND o.test = false AND (o.source IS NULL OR o.source IN ('BACKFILL', 'INCREMENTAL'))`;
    return rows[0];
}

/** An order holding at least one line whose variant is one checkin knows about. */
export interface MirrorAuditOrder {
    legacyId: string | null;
    /** Shopify order name, e.g. "#1042" — what the board sees in Shopify admin. */
    name: string | null;
    customerEmail: string | null;
    financialStatus: string | null;
    totalCents: number;
    totalRefundedCents: number;
    cancelledAt: Date | null;
    processedAt: Date | null;
    /** Order-level coupon codes (shop_order.discount_codes text[] @default([])). */
    discountCodes: string[];
    /** Which of the requested variant ids this order's lines matched. */
    matchedVariantIds: string[];
}

/**
 * Every non-test order with a non-removed line whose variant_legacy_id is one of
 * `variantIds` — i.e. the orders that SHOULD reconcile to a membership or program.
 * Donations/t-shirts/etc. never match and are deliberately absent.
 */
export async function ordersForVariants(variantIds: string[]): Promise<MirrorAuditOrder[]> {
    if (variantIds.length === 0) return [];
    const db = await getClient();
    if (!db) return [];
    const lines = await db.shopOrderLine.findMany({
        where: { removed: false, variantLegacyId: { in: variantIds } },
        select: { orderGid: true, variantLegacyId: true },
    });
    const matched = new Map<string, Set<string>>();
    for (const l of lines) {
        if (l.variantLegacyId === null) continue;
        const set = matched.get(l.orderGid) ?? new Set<string>();
        set.add(l.variantLegacyId);
        matched.set(l.orderGid, set);
    }
    if (matched.size === 0) return [];
    const orders = await db.shopOrder.findMany({
        where: { test: false, ...apiSource(), shopifyGid: { in: [...matched.keys()] } },
        orderBy: { legacyId: { sort: "asc", nulls: "last" } },
        select: {
            shopifyGid: true,
            legacyId: true,
            name: true,
            customerEmail: true,
            financialStatus: true,
            totalCents: true,
            totalRefundedCents: true,
            discountCodes: true,
            cancelledAt: true,
            processedAt: true,
        },
    });
    return orders.map(({ shopifyGid, ...o }) => ({ ...o, matchedVariantIds: [...(matched.get(shopifyGid) ?? [])].sort() }));
}

/** Every non-test order whose buyer email is one of `emails`, compared case-insensitively. */
export async function ordersByCustomerEmails(emails: string[]): Promise<MirrorOrder[]> {
    const wanted = [...new Set(emails.map((e) => e.trim()).filter(Boolean))];
    if (wanted.length === 0) return [];
    const db = await getClient();
    if (!db) return [];
    const rows = await db.shopOrder.findMany({
        where: { test: false, AND: [apiSource(), { OR: wanted.map((email) => ({ customerEmail: sameAddress(email) })) }] },
        orderBy: { legacyId: { sort: "asc", nulls: "last" } },
        select: ORDER_SELECT,
    });
    return rows.map(toMirrorOrder);
}

/**
 * Which of the given numeric order ids exist in the mirror as REAL orders.
 * `test = false` matches every other read here: a test-mode order must not
 * serve as the payment basis that turns an activation "ORDER_MATCHED".
 */
export async function orderLegacyIdsPresent(legacyIds: string[]): Promise<Set<string>> {
    if (legacyIds.length === 0) return new Set();
    const db = await getClient();
    if (!db) return new Set();
    const rows = await db.shopOrder.findMany({
        where: { test: false, ...apiSource(), legacyId: { in: legacyIds } },
        select: { legacyId: true },
    });
    return new Set(rows.flatMap((r) => (r.legacyId === null ? [] : [r.legacyId])));
}

/** The Shopify Payments balance-transaction types that open or settle a dispute. */
const DISPUTE_TXN_TYPES = ["DISPUTE_WITHDRAWAL", "DISPUTE_REVERSAL", "CHARGEBACK_HOLD", "CHARGEBACK_HOLD_RELEASE"];

/**
 * Disputes still open or lost per order, among the given GIDs; an order with none is
 * absent. A dispute withdraws the disputed amount (DISPUTE_WITHDRAWAL) or holds it
 * (CHARGEBACK_HOLD); a won dispute returns it (DISPUTE_REVERSAL, CHARGEBACK_HOLD_RELEASE).
 * An order counts while its withdrawals are not returned in full or a hold is unreleased.
 * The count is the disputes opened, so a rising count is a new dispute.
 * Only API-synced disputes on real, API-synced orders count.
 */
export async function orderDisputeCounts(orderGids: string[]): Promise<Map<string, number>> {
    if (orderGids.length === 0) return new Map();
    const db = await getClient();
    if (!db) return new Map();
    const txns = await db.shopBalanceTransaction.findMany({
        where: { orderGid: { in: orderGids }, AND: [apiSource()], type: { in: DISPUTE_TXN_TYPES } },
        select: { orderGid: true, type: true, amountCents: true },
    });
    const byOrder = new Map<string, { withdrawals: number; withdrawnNet: number; holds: number; releases: number }>();
    for (const { orderGid, type, amountCents } of txns) {
        if (orderGid === null) continue;
        const t = byOrder.get(orderGid) ?? { withdrawals: 0, withdrawnNet: 0, holds: 0, releases: 0 };
        if (type === "DISPUTE_WITHDRAWAL") t.withdrawals++;
        if (type === "DISPUTE_WITHDRAWAL" || type === "DISPUTE_REVERSAL") t.withdrawnNet += amountCents;
        if (type === "CHARGEBACK_HOLD") t.holds++;
        if (type === "CHARGEBACK_HOLD_RELEASE") t.releases++;
        byOrder.set(orderGid, t);
    }
    const counts = new Map<string, number>();
    for (const [gid, t] of byOrder) {
        const outstanding = (t.withdrawals > 0 && t.withdrawnNet < 0) || t.holds > t.releases;
        if (outstanding) counts.set(gid, Math.max(t.withdrawals, t.holds));
    }
    if (counts.size === 0) return counts;
    const real = await db.shopOrder.findMany({
        where: { test: false, ...apiSource(), shopifyGid: { in: [...counts.keys()] } },
        select: { shopifyGid: true },
    });
    const realGids = new Set(real.map((o) => o.shopifyGid));
    return new Map([...counts].filter(([gid]) => realGids.has(gid)));
}

/**
 * Whether the order's disputes were all returned in full (won), by the rule
 * `orderDisputeCounts` uses: false while one is open or lost, or when no return is
 * synced yet; null when the mirror is not connected.
 */
export async function orderDisputesReturned(orderGid: string): Promise<boolean | null> {
    const db = await getClient();
    if (!db) return null;
    const returns = await db.shopBalanceTransaction.count({
        where: { orderGid, AND: [apiSource()], type: { in: ["DISPUTE_REVERSAL", "CHARGEBACK_HOLD_RELEASE"] } },
    });
    return returns > 0 && !(await orderDisputeCounts([orderGid])).has(orderGid);
}

/**
 * The smallest real (non-test) order legacy id in the mirror — the mirror's low-water mark.
 * An activation whose recorded order id sits BELOW this predates the mirror's coverage and is
 * unverifiable-by-design, not a gap. Null when the mirror holds no non-test orders (or is
 * unwired) → the caller then treats every not-in-mirror id as a real gap.
 * legacy_id is numeric-in-text; the ::bigint cast orders them numerically, ::text hands JS a
 * string to BigInt-parse without numeric coercion.
 * ponytail: assumes every legacy_id parses as bigint — true for Shopify order ids.
 */
export async function minRealOrderLegacyId(): Promise<bigint | null> {
    const db = await getClient();
    if (!db) return null;
    // `~ '^[0-9]+$'` guards the ::bigint cast: a single non-numeric legacy_id (a
    // hand-loaded/test row) would otherwise throw for the WHOLE aggregate and
    // 500 the audit. Shopify ids are always numeric, so this skips only junk.
    const rows = await db.$queryRaw<{ minLegacyId: string | null }[]>`
        SELECT min(legacy_id::bigint)::text AS "minLegacyId"
        FROM shop_order o WHERE o.test = false AND (o.source IS NULL OR o.source IN ('BACKFILL', 'INCREMENTAL')) AND o.legacy_id ~ '^[0-9]+$'`;
    const v = rows[0]?.minLegacyId;
    return v == null ? null : BigInt(v);
}

// ── income reads (the @checkin/income PayoutMirror port) ───────────────────
//
// Income reconciles payouts against QuickBooks, so it reads the hand-loaded
// history too: these reads skip only TEST_LOADED rows, unlike the reconciler's
// API-only reads above. Each row carries its raw `source`; the income library
// maps it. No customer column is selected: income never learns who bought.

export interface IncomeMirrorPayoutRow {
    payoutGid: string;
    issuedAt: Date;
    status: string;
    netCents: number;
    currency: string | null;
    source: string | null;
}

export interface IncomeMirrorTxnRow {
    txnGid: string;
    type: string;
    orderGid: string | null;
    orderName: string | null;
    amountCents: number;
    feeCents: number;
    netCents: number;
    source: string | null;
}

export interface IncomeMirrorLineRow {
    orderGid: string;
    variantId: string | null;
    title: string | null;
    sku: string | null;
    quantity: number;
    /** Units still on the line after edits and refunds; `quantity` when the row predates the column. */
    currentQuantity: number;
    priceCents: number;
    discountCents: number;
}

export interface IncomeMirrorItemRow {
    variantId: string;
    title: string | null;
    sku: string | null;
}

// `source IS DISTINCT FROM 'TEST_LOADED'`: a null source (a row written before the
// column existed) counts as real.
function notTestLoaded() {
    return { OR: [{ source: null }, { source: { not: "TEST_LOADED" as const } }] };
}

const PAYOUT_SELECT = {
    payoutGid: true,
    issuedAt: true,
    status: true,
    netCents: true,
    currency: true,
    source: true,
} as const;

type PayoutRow = Prisma.ShopPayoutGetPayload<{ select: typeof PAYOUT_SELECT }>;

// The reads filter `issuedAt: { not: null }`, so the guard only narrows the type.
function toIncomePayout(p: PayoutRow): IncomeMirrorPayoutRow[] {
    return p.issuedAt === null
        ? []
        : [{ payoutGid: p.payoutGid, issuedAt: p.issuedAt, status: p.status ?? "", netCents: p.netCents, currency: p.currency, source: p.source }];
}

/** Paid payouts issued on or after `from`, oldest first. */
export async function incomePaidPayoutsSince(from: Date): Promise<IncomeMirrorPayoutRow[]> {
    const db = await getClient();
    if (!db) return [];
    const rows = await db.shopPayout.findMany({
        where: { status: { equals: "PAID", mode: "insensitive" }, issuedAt: { not: null, gte: from }, ...notTestLoaded() },
        orderBy: [{ issuedAt: "asc" }, { payoutGid: "asc" }],
        select: PAYOUT_SELECT,
    });
    return rows.flatMap(toIncomePayout);
}

/** How many days after issue the Shopify reader stops re-reading a payout: s-read's REREAD_WINDOW_DAYS. */
export const PAYOUT_REREAD_WINDOW_DAYS = 30;

/** Statuses a payout ends in at the store; any other status may still change to paid. */
const FINAL_PAYOUT_STATUSES = ["PAID", "FAILED", "CANCELED"];

/**
 * Payouts issued before `now` less the reader's re-read window that are still in a status that
 * may change to paid, oldest first. The reader no longer re-reads them, so their status may be stale.
 */
export async function unpaidPayoutsPastRereadWindow(now: Date): Promise<IncomeMirrorPayoutRow[]> {
    const db = await getClient();
    if (!db) return [];
    const before = new Date(now.getTime() - PAYOUT_REREAD_WINDOW_DAYS * 24 * 60 * 60 * 1000);
    const rows = await db.shopPayout.findMany({
        where: {
            issuedAt: { not: null, lt: before },
            AND: [
                notTestLoaded(),
                { OR: [{ status: null }, { NOT: FINAL_PAYOUT_STATUSES.map((s) => ({ status: { equals: s, mode: "insensitive" as const } })) }] },
            ],
        },
        orderBy: [{ issuedAt: "asc" }, { payoutGid: "asc" }],
        select: PAYOUT_SELECT,
    });
    return rows.flatMap(toIncomePayout);
}

/** One payout in any status, or null when absent, undated or test-loaded. */
export async function incomePayout(gid: string): Promise<IncomeMirrorPayoutRow | null> {
    const db = await getClient();
    if (!db) return null;
    const row = await db.shopPayout.findFirst({
        where: { payoutGid: gid, issuedAt: { not: null }, ...notTestLoaded() },
        select: PAYOUT_SELECT,
    });
    return row ? (toIncomePayout(row)[0] ?? null) : null;
}

/** A payout's balance transactions, with each one's order name. */
export async function incomePayoutTransactions(payoutGid: string): Promise<IncomeMirrorTxnRow[]> {
    const db = await getClient();
    if (!db) return [];
    const txns = await db.shopBalanceTransaction.findMany({
        where: { payoutGid, ...notTestLoaded() },
        orderBy: [{ transactionDate: { sort: "asc", nulls: "last" } }, { txnGid: "asc" }],
        select: { txnGid: true, type: true, orderGid: true, amountCents: true, feeCents: true, netCents: true, source: true },
    });
    const orderGids = [...new Set(txns.flatMap((t) => (t.orderGid === null ? [] : [t.orderGid])))];
    const orders = orderGids.length
        ? await db.shopOrder.findMany({ where: { shopifyGid: { in: orderGids } }, select: { shopifyGid: true, name: true } })
        : [];
    const nameOf = new Map(orders.map((o) => [o.shopifyGid, o.name]));
    return txns.map((t) => ({ ...t, orderName: t.orderGid === null ? null : (nameOf.get(t.orderGid) ?? null) }));
}

/** The given orders' non-removed lines. */
export async function incomeOrderLines(orderGids: string[]): Promise<IncomeMirrorLineRow[]> {
    if (orderGids.length === 0) return [];
    const db = await getClient();
    if (!db) return [];
    const rows = await db.shopOrderLine.findMany({
        where: { orderGid: { in: orderGids }, removed: false },
        orderBy: [{ orderGid: "asc" }, { lineGid: "asc" }],
        select: { orderGid: true, variantLegacyId: true, title: true, sku: true, quantity: true, currentQuantity: true, priceCents: true, discountCents: true },
    });
    return rows.map(({ variantLegacyId, currentQuantity, ...l }) => ({ ...l, variantId: variantLegacyId, currentQuantity: currentQuantity ?? l.quantity }));
}

/** The given orders' current subtotals. */
export async function incomeOrderSubtotals(orderGids: string[]): Promise<{ orderGid: string; subtotalCents: number }[]> {
    if (orderGids.length === 0) return [];
    const db = await getClient();
    if (!db) return [];
    const rows = await db.shopOrder.findMany({
        where: { shopifyGid: { in: orderGids } },
        select: { shopifyGid: true, subtotalCents: true },
    });
    return rows.map((r) => ({ orderGid: r.shopifyGid, subtotalCents: r.subtotalCents }));
}

/** Every variant on a real order's line, with the title and SKU of its newest order. */
export async function incomeItemsSeen(): Promise<IncomeMirrorItemRow[]> {
    const db = await getClient();
    if (!db) return [];
    // DISTINCT ON across the join has no Prisma query form.
    return db.$queryRaw<IncomeMirrorItemRow[]>`
        SELECT DISTINCT ON (l.variant_legacy_id) l.variant_legacy_id AS "variantId", l.title, l.sku
        FROM shop_order_line l
        JOIN shop_order o ON o.shopify_gid = l.order_gid
        WHERE l.variant_legacy_id IS NOT NULL AND o.test = false AND o.source IS DISTINCT FROM 'TEST_LOADED'
        ORDER BY l.variant_legacy_id, o.updated_at DESC NULLS LAST`;
}
