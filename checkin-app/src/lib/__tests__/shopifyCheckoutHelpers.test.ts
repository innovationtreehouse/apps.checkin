import {
    CHECKOUT_API_VERSION,
    CITEST_CHECKOUT_ACCOUNT_ID,
    CITEST_CHECKOUT_PROGRAM_ID,
    citestCartLink,
    isBotChallenge,
    orderForProduct,
    restockTypeFor,
    type CheckoutOrder,
} from "../../../shopify-live/checkoutHelpers";
import { CITEST_PROGRAM_ID_BASE } from "../../../shopify-live/guard";
import { SHOPIFY_API_VERSION } from "@/lib/shopify/client";

describe("shopify checkout helpers", () => {
    it("reads orders at the app's pinned Admin API version", () => {
        expect(CHECKOUT_API_VERSION).toBe(SHOPIFY_API_VERSION);
    });

    it("builds the app's cart link with ids in the reserved citest range", () => {
        for (const id of [CITEST_CHECKOUT_PROGRAM_ID, CITEST_CHECKOUT_ACCOUNT_ID]) {
            expect(id).toBeGreaterThanOrEqual(CITEST_PROGRAM_ID_BASE);
            expect(id).toBeLessThan(CITEST_PROGRAM_ID_BASE + 100);
        }
        const url = new URL(citestCartLink("dev.myshopify.com", "4242"));
        expect(url.host).toBe("dev.myshopify.com");
        expect(url.pathname).toBe("/cart/4242:1");
        expect(url.searchParams.get("attributes[Program_ID]")).toBe(String(CITEST_CHECKOUT_PROGRAM_ID));
        expect(url.searchParams.get("attributes[CheckMeIn_Account_ID]")).toBe(String(CITEST_CHECKOUT_ACCOUNT_ID));
    });

    it.each([
        ["https://dev.myshopify.com/challenge", true],
        ["https://dev.myshopify.com/challenge/abc", true],
        ["https://newassets.hcaptcha.com/captcha/v1/x", true],
        ["https://challenges.cloudflare.com/cdn-cgi/x", true],
        ["https://www.google.com/recaptcha/api2/anchor", true],
        ["https://dev.myshopify.com/checkouts/cn/abc", false],
        ["https://dev.myshopify.com/products/challenge-cup", false],
        ["https://www.google.com/search", false],
        ["about:blank", false],
        ["not a url", false],
    ])("isBotChallenge(%s) is %s", (url, expected) => {
        expect(isBotChallenge(["https://dev.myshopify.com/checkouts/cn/abc", url])).toBe(expected);
    });

    it("finds the order by product id", () => {
        const order = (id: number, productId: number | null): CheckoutOrder => ({
            id,
            test: true,
            note_attributes: [],
            discount_codes: [],
            line_items: [{ id: 1, product_id: productId, variant_id: 2, quantity: 1, current_quantity: 1, fulfillable_quantity: 1, properties: [] }],
        });
        expect(orderForProduct([order(1, 10), order(2, null), order(3, 30)], "30")?.id).toBe(3);
        expect(orderForProduct([order(1, 10)], "30")).toBeNull();
    });

    it("restocks an unfulfilled seat with cancel and a fulfilled one with return", () => {
        expect(restockTypeFor({ fulfillable_quantity: 1 })).toBe("cancel");
        expect(restockTypeFor({ fulfillable_quantity: 0 })).toBe("return");
    });
});
