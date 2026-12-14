/**
 * Whether the installed Shopify app holds the Admin API permissions (access scopes)
 * that the store-closed switch and the claim-first trial use. Each store grants its
 * own, so the app reads its own install's grants rather than trusting another store's.
 */
import { redactSecrets } from "@checkin/utils";
import { config } from "@/lib/config";
import { message, withTimeout, type ConfigCheck } from "@/lib/configHealth";
import { getAccessToken, SHOPIFY_API_VERSION, shopifyFetch } from "@/lib/shopify/client";

export interface RequiredShopifyScope {
    handle: string;
    /** Completes "the app is missing permission <handle>, …". */
    purpose: string;
    /** Whether closing the store to program seats calls with it. */
    gatesStoreClose: boolean;
}

/** The scopes the store switch, Sync to Shopify and the live order read call with. */
export const REQUIRED_SHOPIFY_SCOPES: readonly RequiredShopifyScope[] = [
    // PUT products/{id}.json (status draft), POST products.json and productUpdate (UNLISTED); also covers the productVariant reads.
    { handle: "write_products", purpose: "needed to hide program items at the store switch and to create reserved-seat items with Sync to Shopify", gatesStoreClose: true },
    // inventoryActivate and inventoryAdjustQuantities; also covers the inventoryItem reads.
    { handle: "write_inventory", purpose: "needed to set program stock to 0 at the store switch", gatesStoreClose: true },
    // The locations query in the program stock read, which picks the location the stock is held at.
    { handle: "read_locations", purpose: "needed to find the store location that holds program stock", gatesStoreClose: true },
    // The live order state read (lib/finance/reconcile/liveOrder.ts).
    { handle: "read_orders", purpose: "needed to check whether a paid order was refunded before its enrollment or application activates", gatesStoreClose: false },
];

/** Shopify's write_X grant includes read_X. */
export function scopeGranted(granted: ReadonlySet<string>, handle: string): boolean {
    if (granted.has(handle)) return true;
    return handle.startsWith("read_") && granted.has(`write_${handle.slice("read_".length)}`);
}

export function missingShopifyScopes(granted: Iterable<string>): RequiredShopifyScope[] {
    const set = new Set(granted);
    return REQUIRED_SHOPIFY_SCOPES.filter((s) => !scopeGranted(set, s.handle));
}

export type ShopifyScopeCheck =
    | { checked: true; missing: RequiredShopifyScope[] }
    | { checked: false; reason: string };

const READ_SCOPES = "query AppAccessScopes { currentAppInstallation { accessScopes { handle } } }";

type ScopesBody = {
    data?: { currentAppInstallation?: { accessScopes?: { handle: string }[] } | null };
    errors?: { message?: string }[];
};

async function readGrantedScopes(): Promise<string[]> {
    const storeDomain = config.shopifyStoreDomain();
    const accessToken = await getAccessToken();
    if (!storeDomain || !accessToken) throw new Error("Shopify credentials are missing or no access token was issued");
    const res = await shopifyFetch(`https://${storeDomain}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": accessToken },
        body: JSON.stringify({ query: READ_SCOPES }),
    }, "Shopify permissions read");
    if (!res.ok) throw new Error(`Shopify answered ${res.status}`);
    const body = (await res.json()) as ScopesBody;
    const errors = (body.errors ?? []).map((e) => e.message ?? "unknown error");
    if (errors.length > 0) throw new Error(`Shopify answered: ${errors.join("; ")}`);
    const scopes = body.data?.currentAppInstallation?.accessScopes;
    if (!scopes) throw new Error("Shopify's answer did not list the app's permissions");
    return scopes.map((s) => s.handle);
}

/** Reads the install's granted scopes and lists the required ones it lacks. Never throws. On CHECKIN_ENV=local the Shopify mock grants everything. */
export async function checkShopifyScopes(): Promise<ShopifyScopeCheck> {
    if (config.shopifyMockActive()) return { checked: true, missing: [] };
    try {
        return { checked: true, missing: missingShopifyScopes(await readGrantedScopes()) };
    } catch (err) {
        return { checked: false, reason: redactSecrets(message(err)) };
    }
}

export function missingScopeLine(scope: RequiredShopifyScope): string {
    return `Shopify: the app is missing permission ${scope.handle}, ${scope.purpose}.`;
}

export function uncheckedScopesLine(reason: string): string {
    return `Couldn't check Shopify permissions: ${reason}.`;
}

const ID = "shopify-app-permissions";
const LABEL = "Shopify app permissions";

/** The missing scopes that closing the store calls with. */
export function missingForStoreClose(missing: readonly RequiredShopifyScope[]): RequiredShopifyScope[] {
    return missing.filter((s) => s.gatesStoreClose);
}

/** The System Status rows: one red row per missing scope, or one for a failed read. Read live, so they stay off the nav badge. */
export async function getShopifyScopeHealth(): Promise<ConfigCheck[]> {
    let result: ShopifyScopeCheck;
    try {
        result = await withTimeout(checkShopifyScopes(), "Shopify");
    } catch (err) {
        result = { checked: false, reason: message(err) };
    }
    if (!result.checked) return [{ id: ID, label: LABEL, ok: false, detail: uncheckedScopesLine(result.reason) }];
    if (result.missing.length === 0) {
        return [{ id: ID, label: LABEL, ok: true, detail: "The app holds every permission the store switch, the reserved-seat items and the live order read need." }];
    }
    return result.missing.map((scope) => ({ id: `${ID}-${scope.handle}`, label: LABEL, ok: false, detail: missingScopeLine(scope) }));
}
