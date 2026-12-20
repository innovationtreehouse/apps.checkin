import { SHOPIFY_API_VERSION } from "@/lib/shopify/client";
import {
    DEV_SEED_MEMBERSHIP_HANDLE,
    DEV_SEED_PROGRAMS,
    DEV_SEED_VOLUNTEER_DISCOUNT_CODE,
    devSeedProgramHandle,
} from "@/lib/dev/linkNames";

// One-time setup of the dev store's `dev-seed` catalog (docs/in-design/DEV_RESET.md, "Shopify dev store").
// Creates only what is missing; never changes or deletes an existing product, variant or discount.

export const DEV_SEED_TAG = "dev-seed";
const MEMBERSHIP_PRICE = "100.00";
const PROGRAM_PRICE = "50.00";

export interface NewProduct {
    title: string;
    handle: string;
    /** Membership-year variant titles; omitted for a program's single variant. */
    years?: string[];
    price: string;
}

export interface DevStoreAdmin {
    productByHandle(handle: string): Promise<{ id: string; variantTitles: string[] } | null>;
    createProduct(product: NewProduct): Promise<string>;
    addYearVariant(productId: string, year: string, price: string): Promise<void>;
    discountCodeExists(code: string): Promise<boolean>;
    /** A code taking 100% off the membership product, for any customer, with no end date. */
    createVolunteerDiscount(code: string, membershipProductId: string): Promise<void>;
}

export interface DevStoreSetupReport {
    created: string[];
    present: string[];
}

/** Creates the membership product with a variant per `years`, each seeded program's two products, and the volunteer code, where missing. */
export async function ensureDevStoreCatalog(admin: DevStoreAdmin, years: readonly number[]): Promise<DevStoreSetupReport> {
    const report: DevStoreSetupReport = { created: [], present: [] };
    const titles = years.map(String);

    let membership = await admin.productByHandle(DEV_SEED_MEMBERSHIP_HANDLE);
    if (!membership) {
        const id = await admin.createProduct({ title: "dev-seed Membership", handle: DEV_SEED_MEMBERSHIP_HANDLE, years: titles, price: MEMBERSHIP_PRICE });
        membership = { id, variantTitles: titles };
        report.created.push(`product "${DEV_SEED_MEMBERSHIP_HANDLE}" with variants ${titles.join(", ")}`);
    } else {
        report.present.push(`product "${DEV_SEED_MEMBERSHIP_HANDLE}"`);
        for (const year of titles) {
            if (membership.variantTitles.includes(year)) {
                report.present.push(`variant "${year}"`);
                continue;
            }
            await admin.addYearVariant(membership.id, year, MEMBERSHIP_PRICE);
            report.created.push(`variant "${year}" on "${DEV_SEED_MEMBERSHIP_HANDLE}"`);
        }
    }

    for (const name of DEV_SEED_PROGRAMS) {
        for (const kind of ["public", "claimant"] as const) {
            const handle = devSeedProgramHandle(name, kind);
            if (await admin.productByHandle(handle)) {
                report.present.push(`product "${handle}"`);
                continue;
            }
            await admin.createProduct({ title: `dev-seed ${name}${kind === "claimant" ? " reserved seat" : ""}`, handle, price: PROGRAM_PRICE });
            report.created.push(`product "${handle}"`);
        }
    }

    if (await admin.discountCodeExists(DEV_SEED_VOLUNTEER_DISCOUNT_CODE)) {
        report.present.push(`discount code "${DEV_SEED_VOLUNTEER_DISCOUNT_CODE}"`);
    } else {
        await admin.createVolunteerDiscount(DEV_SEED_VOLUNTEER_DISCOUNT_CODE, membership.id);
        report.created.push(`discount code "${DEV_SEED_VOLUNTEER_DISCOUNT_CODE}"`);
    }
    return report;
}

/** The Admin API calls the setup and the link step make, over plain fetch with `accessToken`. */
export function devStoreAdmin(storeDomain: string, accessToken: string): DevStoreAdmin {
    const base = `https://${storeDomain}/admin/api/${SHOPIFY_API_VERSION}`;
    const headers = { "Content-Type": "application/json", "X-Shopify-Access-Token": accessToken };

    async function call<T>(what: string, path: string, body?: unknown): Promise<T> {
        const res = await fetch(`${base}${path}`, {
            method: body === undefined ? "GET" : "POST",
            headers,
            ...(body !== undefined && { body: JSON.stringify(body) }),
            signal: AbortSignal.timeout(20_000),
        });
        if (!res.ok) throw new Error(`Shopify ${what} failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
        return (await res.json()) as T;
    }

    async function graphql<T>(what: string, query: string, variables: Record<string, unknown>): Promise<T> {
        const body = await call<{ data?: T; errors?: unknown[] }>(what, "/graphql.json", { query, variables });
        if (body.errors?.length || !body.data) throw new Error(`Shopify ${what} failed: ${JSON.stringify(body.errors ?? "no data").slice(0, 300)}`);
        return body.data;
    }

    const variant = (price: string, year?: string) => ({ ...(year && { option1: year }), price, requires_shipping: false });

    return {
        async productByHandle(handle) {
            // Every status: a draft or archived product still holds its handle, and a create would get "<handle>-1".
            const { products } = await call<{ products?: { id: number; variants?: { title: string }[] }[] }>(
                `find product ${handle}`,
                `/products.json?handle=${encodeURIComponent(handle)}&status=active,archived,draft&fields=id,variants`,
            );
            const p = products?.[0];
            return p ? { id: String(p.id), variantTitles: (p.variants ?? []).map((v) => v.title) } : null;
        },
        async createProduct({ title, handle, years, price }) {
            const { product } = await call<{ product: { id: number } }>(`create product ${handle}`, "/products.json", {
                product: {
                    title,
                    handle,
                    tags: DEV_SEED_TAG,
                    status: "active",
                    ...(years ? { options: [{ name: "Membership year" }], variants: years.map((y) => variant(price, y)) } : { variants: [variant(price)] }),
                },
            });
            return String(product.id);
        },
        async addYearVariant(productId, year, price) {
            await call(`add variant ${year}`, `/products/${productId}/variants.json`, { variant: variant(price, year) });
        },
        async discountCodeExists(code) {
            const data = await graphql<{ codeDiscountNodeByCode: { id: string } | null }>(
                "find discount code",
                "query DevSeedCode($code: String!) { codeDiscountNodeByCode(code: $code) { id } }",
                { code },
            );
            return data.codeDiscountNodeByCode !== null;
        },
        async createVolunteerDiscount(code, membershipProductId) {
            const data = await graphql<{ discountCodeBasicCreate: { userErrors: { message: string }[] } }>(
                "create volunteer discount",
                "mutation DevSeedVolunteer($discount: DiscountCodeBasicInput!) { discountCodeBasicCreate(basicCodeDiscount: $discount) { userErrors { message } } }",
                {
                    discount: {
                        title: `${DEV_SEED_TAG} volunteer membership`,
                        code,
                        startsAt: new Date().toISOString(),
                        customerSelection: { all: true },
                        customerGets: {
                            value: { percentage: 1 },
                            items: { products: { productsToAdd: [`gid://shopify/Product/${membershipProductId}`] } },
                        },
                    },
                },
            );
            const errors = data.discountCodeBasicCreate.userErrors;
            if (errors.length) throw new Error(`Shopify create volunteer discount failed: ${errors.map((e) => e.message).join("; ")}`);
        },
    };
}
