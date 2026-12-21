/**
 * LIVE checkout on the dev store: one seat bought through the password-protected
 * storefront with the Bogus gateway, then read back, refunded with restock and
 * removed. docs/ops/vendor-assumptions.md, "The Shopify checkout (SHOP-14, 15, 16)".
 *
 * Run by playwright.shopify-live.config.ts only. The guard and the storefront
 * password are checked at load, so a refusal leaves no test result and the
 * report job reads it as "could not run". A refused password or a bot challenge
 * skips every test for the same reason; the spec never tries to solve a challenge.
 */
import { test, expect, errors, type Locator, type Page } from "@playwright/test";
import { assertLiveTestStore, CITEST_PREFIX } from "./guard";
import {
    CHECKOUT_API_VERSION,
    CITEST_CHECKOUT_ACCOUNT_ID,
    CITEST_CHECKOUT_PROGRAM_ID,
    citestCartLink,
    isBotChallenge,
    orderForProduct,
    restockTypeFor,
    type CheckoutOrder,
} from "./checkoutHelpers";

const DOMAIN = assertLiveTestStore(process.env);
const STOREFRONT_PASSWORD = process.env.SHOPIFY_LIVE_STOREFRONT_PASSWORD;
if (!STOREFRONT_PASSWORD) throw new Error("shopify-checkout: SHOPIFY_LIVE_STOREFRONT_PASSWORD is not set");

const STOCK = 3;
const ADMIN = `https://${DOMAIN}/admin/api/${CHECKOUT_API_VERSION}`;

let token: string | null = null;

class AdminError extends Error {
    constructor(message: string, readonly status: number) {
        super(message);
    }
}

async function admin<T>(method: string, path: string, body?: unknown): Promise<T> {
    if (!token) {
        const res = await fetch(`https://${DOMAIN}/admin/oauth/access_token`, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
                grant_type: "client_credentials",
                client_id: process.env.SHOPIFY_CLIENT_ID!,
                client_secret: process.env.SHOPIFY_CLIENT_SECRET!,
            }).toString(),
            signal: AbortSignal.timeout(20_000),
        });
        if (!res.ok) throw new Error(`token exchange -> ${res.status}`);
        token = ((await res.json()) as { access_token: string }).access_token;
    }
    const res = await fetch(`${ADMIN}/${path}`, {
        method,
        headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
    });
    if (method === "DELETE" && res.status === 404) return undefined as T;
    if (!res.ok) throw new AdminError(`${method} ${path} -> ${res.status}: ${(await res.text()).slice(0, 300)}`, res.status);
    const text = await res.text();
    return (text ? JSON.parse(text) : undefined) as T;
}

async function inventoryLevel(inventoryItemId: number): Promise<{ available: number; locationId: number }> {
    const { inventory_levels } = await admin<{ inventory_levels: { available: number; location_id: number }[] }>(
        "GET",
        `inventory_levels.json?inventory_item_ids=${inventoryItemId}`,
    );
    if (inventory_levels.length !== 1) throw new Error(`expected one inventory level, got ${inventory_levels.length}`);
    return { available: inventory_levels[0].available, locationId: inventory_levels[0].location_id };
}

/** Polls `read` until it returns a value `done` accepts, or returns the last value after the deadline. */
async function poll<T>(read: () => Promise<T>, done: (v: T) => boolean, ms = 60_000): Promise<T> {
    const until = Date.now() + ms;
    let value = await read();
    while (!done(value) && Date.now() < until) {
        await new Promise((r) => setTimeout(r, 3_000));
        value = await read();
    }
    return value;
}

/** Retries a 409, which Shopify answers while a just-placed order is not yet in the state the request needs. */
async function retryConflict<T>(send: () => Promise<T>, tries = 5): Promise<T> {
    for (let attempt = 1; ; attempt++) {
        try {
            return await send();
        } catch (err) {
            if (!(err instanceof AdminError) || err.status !== 409 || attempt >= tries) throw err;
            await new Promise((r) => setTimeout(r, 2_000 * attempt));
        }
    }
}

function skipIfChallenged(page: Page): void {
    test.skip(isBotChallenge([page.url(), ...page.frames().map((f) => f.url())]), "bot challenge: the checkout could not run");
}

/** Fills the first visible field of each selector that the page shows. */
async function fillIfShown(page: Page, fields: [string, string][]): Promise<void> {
    for (const [selector, value] of fields) {
        const field = page.locator(selector).filter({ visible: true }).first();
        if (await field.count()) await field.fill(value);
    }
}

async function payWithBogus(page: Page, variantId: string): Promise<void> {
    // The storefront's own password form, posted directly so no step records the value.
    const unlock = await page.request.post(`https://${DOMAIN}/password`, {
        form: { form_type: "storefront_password", utf8: "✓", password: STOREFRONT_PASSWORD! },
    });
    if (!unlock.ok()) throw new Error(`storefront password -> ${unlock.status()}`);

    await page.goto(citestCartLink(DOMAIN, variantId));
    skipIfChallenged(page);
    test.skip(new URL(page.url()).pathname.startsWith("/password"), "storefront password refused: the checkout could not run");
    await page.waitForURL(/\/checkouts?\//);

    await fillIfShown(page, [
        ['input[name="email"]', "citest-checkout@example.com"],
        ['input[name="firstName"]', "Citest"],
        ['input[name="lastName"]', "Checkout"],
        ['input[name="address1"]', "1 Test Street"],
        ['input[name="city"]', "Springfield"],
        ['input[name="postalCode"]', "62701"],
    ]);
    const zone = page.locator('select[name="zone"]').filter({ visible: true }).first();
    if (await zone.count()) await zone.selectOption("IL");

    // Bogus gateway: card number "1" approves.
    const card: [string, string, string][] = [
        ["card-fields-number", "number", "1"],
        ["card-fields-expiry", "expiry", "12 / 30"],
        ["card-fields-verification_value", "verification_value", "123"],
        ["card-fields-name", "name", "Bogus Gateway"],
    ];
    for (const [frame, name, value] of card) {
        await page.frameLocator(`iframe[name^="${frame}"]`).locator(`input[name="${name}"]`).fill(value);
    }
    const pay = page.getByRole("button", { name: /pay now|complete order/i });
    await pay.click();
    try {
        await page.waitForURL(/thank[-_]you/, { timeout: 120_000 });
    } catch (err) {
        if (!(err instanceof errors.TimeoutError)) throw err;
        throw new Error(`Pay now did not reach the thank-you page in 120 s. ${await stallReport(page, pay).catch(() => "No page state: the page closed or crashed.")}`, { cause: err });
    }
}

/** Where the checkout stopped: URL path, Pay now's state, alert text and invalid field names. Never field values. */
async function stallReport(page: Page, pay: Locator): Promise<string> {
    const short = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 160);
    const alerts = (await page.getByRole("alert").filter({ visible: true }).allInnerTexts()).map(short).filter(Boolean);
    const invalid = (
        await Promise.all(
            page.frames().map((frame) =>
                frame
                    .locator('[aria-invalid="true"]')
                    .evaluateAll((els) =>
                        els.map((el) => {
                            const said = (el.getAttribute("aria-describedby") ?? "")
                                .split(/\s+/)
                                .map((id) => (id && document.getElementById(id)?.textContent) || "")
                                .join(" ");
                            return `${el.getAttribute("name") ?? el.id}${said.trim() ? `: ${said}` : ""}`;
                        }),
                    )
                    .catch(() => [] as string[]),
            ),
        )
    )
        .flat()
        .map(short);
    const payState = (await pay.count()) ? ((await pay.first().isEnabled()) ? "enabled" : "disabled") : "gone";
    return [
        `Path: ${new URL(page.url()).pathname}.`,
        `Pay now: ${payState}.`,
        `Alerts: ${alerts.length ? alerts.slice(0, 5).join(" | ") : "none"}.`,
        `Invalid fields: ${invalid.length ? invalid.slice(0, 8).join(" | ") : "none"}.`,
    ].join(" ");
}

test.describe.configure({ mode: "serial" });

test.describe("live: Bogus-gateway checkout on the dev store", () => {
    let productId: string;
    let variantId: string;
    let inventoryItemId: number;
    let before: number;
    let order: CheckoutOrder | null = null;
    const startedAt = new Date(Date.now() - 60_000).toISOString();
    const findOrder = async () =>
        orderForProduct(
            (await admin<{ orders: CheckoutOrder[] }>("GET", `orders.json?status=any&created_at_min=${encodeURIComponent(startedAt)}&limit=50`)).orders,
            productId,
        );

    test.beforeAll(async ({ browser }) => {
        test.setTimeout(300_000);

        // Created as lib/shopify/products.ts creates a program's product.
        const { product } = await admin<{ product: { id: number; variants: { id: number; inventory_item_id: number }[] } }>(
            "POST",
            "products.json",
            {
                product: {
                    title: `${CITEST_PREFIX}checkout-${Date.now().toString(36)} Program Enrollment`,
                    status: "active",
                    product_type: "Educational Services",
                    variants: [{ price: "1.00", requires_shipping: false, inventory_management: "shopify", inventory_policy: "deny" }],
                },
            },
        );
        productId = String(product.id);
        variantId = String(product.variants[0].id);
        inventoryItemId = product.variants[0].inventory_item_id;

        const { locations } = await admin<{ locations: { id: number; active: boolean }[] }>("GET", "locations.json");
        const location = locations.find((l) => l.active);
        if (!location) throw new Error("the dev store has no active location");
        await admin("POST", "inventory_levels/set.json", { location_id: location.id, inventory_item_id: inventoryItemId, available: STOCK });
        before = (await inventoryLevel(inventoryItemId)).available;
        expect(before).toBe(STOCK);

        const page = await browser.newPage();
        try {
            await payWithBogus(page, variantId);
        } catch (err) {
            skipIfChallenged(page);
            // Left open: Playwright writes the page's aria snapshot to error-context.md once the error is recorded.
            throw err;
        }
        await page.close();

        order = await poll(findOrder, (o) => o !== null);
        if (!order) throw new Error("the checkout finished but no order holds the product");
    });

    test.afterAll(async () => {
        // A checkout that stopped after paying still placed an order.
        if (!order && productId) order = await findOrder().catch(() => null);
        if (order) {
            await admin("POST", `orders/${order.id}/cancel.json`, {}).catch((e) => console.error("cleanup: cancel order", order?.id, e));
            await admin("DELETE", `orders/${order.id}.json`).catch((e) => console.error("cleanup: delete order", order?.id, e));
        }
        if (productId) await admin("DELETE", `products/${productId}.json`).catch((e) => console.error("cleanup: product", productId, e));
    });

    test("[SHOP-14] a test-mode checkout takes the bought seat out of stock", async () => {
        const after = await poll(async () => (await inventoryLevel(inventoryItemId)).available, (n) => n !== before);
        expect(after).toBe(before - 1);
    });

    test("[SHOP-15] the order carries test, the cart attributes and the line fields the webhook reads", async () => {
        const o = order!;
        expect(o.test).toBe(true);
        expect(o.note_attributes).toEqual(
            expect.arrayContaining([
                { name: "CheckMeIn_Account_ID", value: String(CITEST_CHECKOUT_ACCOUNT_ID) },
                { name: "Program_ID", value: String(CITEST_CHECKOUT_PROGRAM_ID) },
                { name: "CheckMeIn_Checkout_Sig", value: "citest-unsigned" },
            ]),
        );
        expect(Array.isArray(o.discount_codes)).toBe(true);
        const line = o.line_items.find((l) => String(l.product_id) === productId)!;
        expect(String(line.variant_id)).toBe(variantId);
        expect(line.quantity).toBe(1);
        expect(line.current_quantity).toBe(1);
        expect(Array.isArray(line.properties)).toBe(true);
    });

    test("[SHOP-16] a refund with restock puts the seat back in stock", async () => {
        const o = order!;
        const line = o.line_items.find((l) => String(l.product_id) === productId)!;
        const { locationId } = await inventoryLevel(inventoryItemId);
        const restockType = restockTypeFor(line);
        const { refund } = await retryConflict(() =>
            admin<{ refund: { refund_line_items: { restock_type: string; location_id: number | null }[] } }>(
                "POST",
                `orders/${o.id}/refunds.json`,
                { refund: { notify: false, refund_line_items: [{ line_item_id: line.id, quantity: 1, restock_type: restockType, location_id: locationId }] } },
            ),
        );
        const after = await poll(async () => (await inventoryLevel(inventoryItemId)).available, (n) => n === before);
        expect(after, `refund line items: ${JSON.stringify(refund.refund_line_items)}`).toBe(before);
    });
});
