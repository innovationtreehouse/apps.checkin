/**
 * @jest-environment node
 */
/**
 * LIVE contract: the two keyed inventory mutations the program-stock writer
 * (lib/shopify/stock.ts) sends, at Admin API 2026-04 and in the same shapes.
 * Asserted:
 * - inventoryActivate resent under one key leaves one level at available 0;
 * - inventoryAdjustQuantities (+1, no compare) resent under one key applies once,
 *   and the resend's reply carries no error, so the writer reads it as applied.
 * Each check logs one `[idempotency] <check>: PASS|FAIL` line plus the raw
 * response fields, so the result reads straight off the workflow log.
 */
jest.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@/lib/email", () => ({ sendEmail: jest.fn() }));

import crypto from "crypto";
import { getAccessToken, shopifyFetch } from "@/lib/shopify/client";
import { ensureLiveStore, testRunName, trackProduct, cleanupTracked } from "./helpers";

const API_VERSION = "2026-04";

interface GqlReply { status: number; data?: Record<string, unknown>; errors?: unknown[] }
interface UserError { code?: string; field?: string[]; message: string }
interface Level { id: string; location: { id: string }; quantities: { quantity: number }[] }
type ActivatePayload = { inventoryLevel: { id: string } | null; userErrors: UserError[] } | undefined;

async function gql(query: string, variables: Record<string, unknown> = {}): Promise<GqlReply> {
    const token = await getAccessToken();
    if (!token) throw new Error("shopify-live: could not mint an Admin API token");
    const res = await shopifyFetch(`https://${process.env.SHOPIFY_STORE_DOMAIN}/admin/api/${API_VERSION}/graphql.json`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token },
        body: JSON.stringify({ query, variables }),
    }, "live idempotency GraphQL");
    const body = (await res.json().catch(() => ({}))) as { data?: Record<string, unknown>; errors?: unknown[] };
    return { status: res.status, data: body.data, errors: body.errors };
}

/** For setup only: throws on any transport, GraphQL or user error. */
async function gqlOk<T>(query: string, variables: Record<string, unknown>, field: string): Promise<T> {
    const r = await gql(query, variables);
    const payload = r.data?.[field] as (T & { userErrors?: UserError[] }) | undefined;
    if (r.status !== 200 || r.errors?.length || !payload || payload.userErrors?.length) {
        throw new Error(`${field} failed: ${JSON.stringify({ status: r.status, errors: r.errors, payload })}`);
    }
    return payload;
}

const ACTIVATE_KEYED = `
    mutation ProgramStockActivate($inventoryItemId: ID!, $locationId: ID!, $idempotencyKey: String!) {
        inventoryActivate(inventoryItemId: $inventoryItemId, locationId: $locationId) @idempotent(key: $idempotencyKey) {
            inventoryLevel { id }
            userErrors { field message }
        }
    }`;

const ACTIVATE_PLAIN = `
    mutation Activate($inventoryItemId: ID!, $locationId: ID!) {
        inventoryActivate(inventoryItemId: $inventoryItemId, locationId: $locationId) {
            inventoryLevel { id }
            userErrors { field message }
        }
    }`;

const ADJUST_STOCK = `
    mutation ProgramStockAdjust($input: InventoryAdjustQuantitiesInput!, $idempotencyKey: String!) {
        inventoryAdjustQuantities(input: $input) @idempotent(key: $idempotencyKey) {
            inventoryAdjustmentGroup { id }
            userErrors { code field message }
        }
    }`;

function report(check: string, outcome: "PASS" | "FAIL", note: string, raw: unknown): void {
    // Straight to stdout: jest's console capture buries console.log under stack frames.
    process.stdout.write(`\n[idempotency] ${check}: ${outcome} — ${note}\n${JSON.stringify(raw, null, 2)}\n`);
}
const passFail = (pass: boolean) => (pass ? "PASS" : "FAIL");

describe("live: Shopify idempotency keys on inventory mutations", () => {
    let itemId: string;
    let locationId: string;

    async function levelsAt(): Promise<Level[]> {
        const r = await gql(`query($id: ID!) { inventoryItem(id: $id) {
            inventoryLevels(first: 50) { nodes { id location { id } quantities(names: ["available"]) { quantity } } } } }`, { id: itemId });
        const item = r.data?.inventoryItem as { inventoryLevels: { nodes: Level[] } } | undefined;
        if (!item) throw new Error(`inventoryItem read failed: ${JSON.stringify(r)}`);
        return item.inventoryLevels.nodes.filter((l) => l.location.id === locationId);
    }
    const available = async () => (await levelsAt())[0]?.quantities[0]?.quantity ?? null;

    beforeAll(async () => {
        ensureLiveStore();
        const created = await gqlOk<{ product: { id: string; variants: { nodes: { inventoryItem: { id: string } }[] } } }>(`
            mutation($product: ProductCreateInput!) {
                productCreate(product: $product) {
                    product { id variants(first: 1) { nodes { inventoryItem { id } } } }
                    userErrors { field message }
                }
            }`, { product: { title: testRunName("idempotency"), status: "DRAFT" } }, "productCreate");
        trackProduct(created.product.id.split("/").pop());
        itemId = created.product.variants.nodes[0].inventoryItem.id;
        await gqlOk(`mutation($id: ID!) { inventoryItemUpdate(id: $id, input: { tracked: true }) { inventoryItem { id } userErrors { field message } } }`,
            { id: itemId }, "inventoryItemUpdate");
        const locs = await gql(`{ locations(first: 50) { nodes { id isActive } } }`);
        const active = (locs.data?.locations as { nodes: { id: string; isActive: boolean }[] } | undefined)?.nodes.find((l) => l.isActive);
        if (!active) throw new Error(`no active location: ${JSON.stringify(locs)}`);
        locationId = active.id;
        process.stdout.write(`\n[idempotency] store ${process.env.SHOPIFY_STORE_DOMAIN} · API ${API_VERSION} · product ${created.product.id} · item ${itemId} · location ${locationId}\n`);
    });

    afterAll(async () => {
        await cleanupTracked();
    });

    it("activate: inventoryActivate with a key, sent twice, is accepted once with no double effect", async () => {
        const vars = { inventoryItemId: itemId, locationId, idempotencyKey: `citest-activate-${crypto.randomUUID()}` };
        const first = await gql(ACTIVATE_KEYED, vars);
        const firstPayload = first.data?.inventoryActivate as ActivatePayload;
        if (first.errors?.length || !firstPayload) {
            report("activate keyed x2", "FAIL", "API REJECTED @idempotent on inventoryActivate — the keyed activate call in lib/shopify/stock.ts would fail", first);
            await gqlOk(ACTIVATE_PLAIN, { inventoryItemId: itemId, locationId }, "inventoryActivate");
            throw new Error("inventoryActivate rejected the idempotency key");
        }
        const second = await gql(ACTIVATE_KEYED, vars);
        const secondPayload = second.data?.inventoryActivate as ActivatePayload;
        const levels = await levelsAt();
        const quantity = levels[0]?.quantities[0]?.quantity ?? null;
        const pass = !firstPayload.userErrors.length && !second.errors?.length && !!secondPayload && !secondPayload.userErrors.length
            && secondPayload.inventoryLevel?.id === firstPayload.inventoryLevel?.id && levels.length === 1 && quantity === 0;
        report("activate keyed x2", passFail(pass), pass ? "second call accepted, same level, one level, available 0" : "see raw fields",
            { key: vars.idempotencyKey, first: { status: first.status, payload: firstPayload }, second: { status: second.status, errors: second.errors, payload: secondPayload }, levelsAtLocation: levels.length, available: quantity });
        if (levels.length === 0) await gqlOk(ACTIVATE_PLAIN, { inventoryItemId: itemId, locationId }, "inventoryActivate");
        expect(pass).toBe(true);
    });

    it("adjust: inventoryAdjustQuantities +1 with one key, sent twice, applies once", async () => {
        const key = `citest-adjust-${crypto.randomUUID()}`;
        const variables = {
            input: { name: "available", reason: "correction", changes: [{ inventoryItemId: itemId, locationId, delta: 1, changeFromQuantity: null }] },
            idempotencyKey: key,
        };
        const before = await available();
        const first = await gql(ADJUST_STOCK, variables);
        const second = await gql(ADJUST_STOCK, variables);
        const after = await available();
        const payload = (r: GqlReply) => r.data?.inventoryAdjustQuantities as { inventoryAdjustmentGroup: { id: string } | null; userErrors: UserError[] } | undefined;
        const clean = (r: GqlReply) => r.status === 200 && !r.errors?.length && !!payload(r) && !payload(r)?.userErrors.length;
        const change = before === null || after === null ? null : after - before;
        const pass = clean(first) && clean(second) && change === 1;
        const note = change === 2 ? "key IGNORED: applied twice (+2)"
            : !clean(second) ? `resend replied with an error, so the writer would not read it as applied; change ${change}`
            : `change ${change}`;
        report("adjust +1 keyed x2", passFail(pass), `${pass ? "applied once (+1), resend replied clean" : note}; available ${before} → ${after}`,
            { key, first: { status: first.status, errors: first.errors, payload: payload(first) }, second: { status: second.status, errors: second.errors, payload: payload(second) }, before, after });
        expect(pass).toBe(true);
    });
});
