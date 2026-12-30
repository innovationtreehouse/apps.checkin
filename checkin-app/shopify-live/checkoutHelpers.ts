/**
 * Pure helpers for the Shopify checkout spec (checkout.shopify-checkout.ts).
 * No app or Playwright imports beyond the cart-link builder, so the unit run
 * covers them (src/lib/__tests__/shopifyCheckoutHelpers.test.ts).
 */
import { buildShopifyCheckoutUrl } from "../src/app/programs/[id]/enroll";
import { CITEST_PROGRAM_ID_BASE } from "./guard";

/** Must equal lib/shopify/client.ts SHOPIFY_API_VERSION; the unit test holds them together. */
export const CHECKOUT_API_VERSION = "2026-01";

/** Program_ID and CheckMeIn_Account_ID for the checkout, inside the reserved citest range. */
export const CITEST_CHECKOUT_PROGRAM_ID = CITEST_PROGRAM_ID_BASE + 98;
export const CITEST_CHECKOUT_ACCOUNT_ID = CITEST_PROGRAM_ID_BASE + 99;

/** The cart link the app would hand a family buying one seat of the variant. */
export function citestCartLink(domain: string, variantId: string): string {
    return buildShopifyCheckoutUrl(domain, variantId, [CITEST_CHECKOUT_ACCOUNT_ID], CITEST_CHECKOUT_PROGRAM_ID, "citest-unsigned");
}

const CHALLENGE_HOSTS = /(^|\.)(hcaptcha\.com|challenges\.cloudflare\.com|recaptcha\.net)$/;

/** Whether a page or any of its frames is on a bot-challenge URL. */
export function isBotChallenge(urls: string[]): boolean {
    return urls.some((raw) => {
        let url: URL;
        try {
            url = new URL(raw);
        } catch {
            return false;
        }
        if (CHALLENGE_HOSTS.test(url.hostname)) return true;
        if (url.hostname === "www.google.com" && url.pathname.startsWith("/recaptcha")) return true;
        return url.pathname === "/challenge" || url.pathname.startsWith("/challenge/");
    });
}

export interface CheckoutOrder {
    id: number;
    test: boolean;
    note_attributes: { name: string; value: string }[];
    discount_codes: { code: string }[];
    line_items: {
        id: number;
        product_id: number | null;
        variant_id: number | null;
        quantity: number;
        current_quantity: number;
        fulfillable_quantity: number;
        properties: unknown[];
    }[];
}

/** The order holding a line of the given product, or null. */
export function orderForProduct(orders: CheckoutOrder[], productId: string): CheckoutOrder | null {
    return orders.find((o) => o.line_items.some((l) => String(l.product_id) === productId)) ?? null;
}

/** Shopify's restock type for refunding one unit: `cancel` while the unit is unfulfilled, `return` once it shipped. */
export function restockTypeFor(line: Pick<CheckoutOrder["line_items"][number], "fulfillable_quantity">): "cancel" | "return" {
    return line.fulfillable_quantity > 0 ? "cancel" : "return";
}
