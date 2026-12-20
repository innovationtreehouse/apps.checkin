import { CITEST_PREFIX, CITEST_PROGRAM_ID_BASE } from "../../../shopify-live/guard";
import { DEV_SEED_TAG } from "@/lib/dev/devStoreSetup";
import { shopifyFetch, SHOPIFY_API_VERSION } from "@/lib/shopify/client";

// The full reset's dev-store clean-out (docs/in-design/DEV_RESET.md, "Shopify dev store"): every order,
// every customer, and the member discount codes the app minted. The dev-seed catalog, the volunteer
// code and the live-test suite's citest objects stay; any other product is listed, never deleted.

/** The scopes the wipe deletes with, checked before it deletes anything. */
export const DEV_STORE_WIPE_SCOPES = ["write_orders", "write_customers", "write_discounts"] as const;

// A minted member code is `PRG{programId}-H{householdId}-…` (lib/programs/memberDiscountCode.ts).
const MINTED_CODE = /^PRG\d+-/;
// The live-test suite mints in a reserved program-id range, and its janitor owns those codes.
const CITEST_CODE = new RegExp(`^PRG${String(CITEST_PROGRAM_ID_BASE).slice(0, -2)}\\d{2}-`);

export interface DevStoreWipeAdmin {
    grantedScopes(): Promise<string[]>;
    orderIds(): Promise<string[]>;
    customerIds(): Promise<string[]>;
    discounts(): Promise<{ id: string; title: string }[]>;
    products(): Promise<{ title: string; tags: string[] }[]>;
    /** Each delete returns Shopify's refusal, or null once the object is gone. */
    deleteOrder(id: string): Promise<string | null>;
    deleteCustomer(id: string): Promise<string | null>;
    deleteDiscount(id: string): Promise<string | null>;
}

export interface DevStoreWipeReport {
    orders: number;
    customers: number;
    discounts: number;
    /** Titles of products that are neither dev-seed nor citest, for a person to look at. */
    unknownProducts: string[];
}

export function isAppMintedCode(title: string): boolean {
    return MINTED_CODE.test(title) && !CITEST_CODE.test(title);
}

export function isKeptProduct(product: { title: string; tags: string[] }): boolean {
    return product.tags.includes(DEV_SEED_TAG) || product.title.includes(CITEST_PREFIX);
}

// Lists from the start each pass, so it ends only once a list comes back empty; any refusal fails the wipe.
async function drain(what: string, list: () => Promise<string[]>, remove: (id: string) => Promise<string | null>): Promise<number> {
    let deleted = 0;
    for (;;) {
        const ids = await list();
        if (ids.length === 0) return deleted;
        const refusals: string[] = [];
        for (const id of ids) {
            const refusal = await remove(id);
            if (refusal) refusals.push(refusal);
            else deleted++;
        }
        if (refusals.length > 0) throw new Error(`${what}: ${refusals.length} of ${ids.length} deletes refused: ${refusals[0]}`);
    }
}

export async function wipeDevStore(admin: DevStoreWipeAdmin): Promise<DevStoreWipeReport> {
    const granted = new Set(await admin.grantedScopes());
    const missing = DEV_STORE_WIPE_SCOPES.filter((s) => !granted.has(s));
    if (missing.length > 0) throw new Error(`the dev store app lacks ${missing.join(", ")}; nothing was deleted`);

    // Orders first: Shopify refuses to delete a customer who has orders.
    const orders = await drain("orders", () => admin.orderIds(), (id) => admin.deleteOrder(id));
    const customers = await drain("customers", () => admin.customerIds(), (id) => admin.deleteCustomer(id));
    const discounts = await drain(
        "discount codes",
        async () => (await admin.discounts()).filter((d) => isAppMintedCode(d.title)).map((d) => d.id),
        (id) => admin.deleteDiscount(id),
    );
    const unknownProducts = (await admin.products()).filter((p) => !isKeptProduct(p)).map((p) => p.title);
    return { orders, customers, discounts, unknownProducts };
}

/** The Admin API calls the wipe makes, over GraphQL with `accessToken`. */
export function devStoreWipeAdmin(storeDomain: string, accessToken: string): DevStoreWipeAdmin {
    const url = `https://${storeDomain}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`;

    async function graphql<T>(what: string, query: string, variables: Record<string, unknown> = {}): Promise<T> {
        const res = await shopifyFetch(
            url,
            {
                method: "POST",
                headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": accessToken },
                body: JSON.stringify({ query, variables }),
            },
            `Shopify ${what}`,
        );
        if (!res.ok) throw new Error(`Shopify ${what} failed: ${res.status}`);
        const body = (await res.json()) as { data?: T; errors?: { message?: string }[] };
        if (body.errors?.length || !body.data) throw new Error(`Shopify ${what} failed: ${body.errors?.map((e) => e.message).join("; ") ?? "no data"}`);
        return body.data;
    }

    async function listAll<T>(field: string, selection: string): Promise<T[]> {
        type Page = { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
        const nodes: T[] = [];
        let after: string | null = null;
        do {
            const data: Record<string, Page> = await graphql(
                `list ${field}`,
                `query($after: String) { ${field}(first: 250, after: $after) { nodes { ${selection} } pageInfo { hasNextPage endCursor } } }`,
                { after },
            );
            nodes.push(...data[field].nodes);
            after = data[field].pageInfo.hasNextPage ? data[field].pageInfo.endCursor : null;
        } while (after);
        return nodes;
    }

    async function remove(what: string, mutation: string, id: string): Promise<string | null> {
        const data = await graphql<Record<string, { userErrors: { message: string }[] }>>(
            `delete ${what}`,
            `mutation($id: ID!) { ${mutation} { userErrors { message } } }`,
            { id },
        );
        const errors = Object.values(data)[0].userErrors;
        return errors.length > 0 ? errors.map((e) => e.message).join("; ") : null;
    }

    return {
        async grantedScopes() {
            const data = await graphql<{ currentAppInstallation: { accessScopes: { handle: string }[] } }>(
                "read access scopes",
                "{ currentAppInstallation { accessScopes { handle } } }",
            );
            return data.currentAppInstallation.accessScopes.map((s) => s.handle);
        },
        orderIds: async () => (await listAll<{ id: string }>("orders", "id")).map((o) => o.id),
        customerIds: async () => (await listAll<{ id: string }>("customers", "id")).map((c) => c.id),
        discounts: async () =>
            (await listAll<{ id: string; codeDiscount: { title?: string } }>("codeDiscountNodes", "id codeDiscount { ... on DiscountCodeBasic { title } }")).map((d) => ({
                id: d.id,
                title: d.codeDiscount.title ?? "",
            })),
        products: () => listAll<{ title: string; tags: string[] }>("products", "title tags"),
        deleteOrder: (id) => remove("order", "orderDelete(orderId: $id)", id),
        deleteCustomer: (id) => remove("customer", "customerDelete(input: { id: $id })", id),
        deleteDiscount: (id) => remove("discount code", "discountCodeDelete(id: $id)", id),
    };
}
