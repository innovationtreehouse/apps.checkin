/**
 * @jest-environment node
 */
/**
 * The order panel on a payment problem: the order's lines with what the app sells
 * them as, its checkout attributes with the signature withheld, and the other orders
 * from the same buyer or for the same product.
 */
import type { MirrorOrder } from "@/lib/shopifyRead/client";

jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        membershipYearVariant: { findMany: jest.fn().mockResolvedValue([{ shopifyVariantId: "M26", membershipYear: 2026 }]) },
        program: { findMany: jest.fn().mockResolvedValue([{ name: "Robotics", shopifyVariantId: "V1", claimantShopifyVariantId: "V1C" }]) },
    },
}));
jest.mock("@/lib/shopifyRead/client", () => ({
    incomeOrderLines: jest.fn(),
    ordersByCustomerEmails: jest.fn(),
    ordersForVariants: jest.fn(),
}));

import * as mirror from "@/lib/shopifyRead/client";
import { orderPanels } from "../reconcile/orderPanel";

function order(legacyId: string, over: Partial<MirrorOrder> = {}): MirrorOrder {
    return {
        orderGid: `gid://shopify/Order/${legacyId}`, legacyId, name: `#${legacyId}`, customerEmail: "pat@example.com", financialStatus: "PAID",
        totalCents: 5000, subtotalCents: 5000, totalRefundedCents: 0, discountCents: 0, discountCodes: [],
        processedAt: null, cancelledAt: null, updatedAt: new Date(), lastSyncedAt: new Date(), noteAttributes: null,
        ...over,
    };
}

const line = (orderGid: string, variantId: string | null, title: string) => ({ orderGid, variantId, title, sku: null, quantity: 1, currentQuantity: 1, priceCents: 5000, discountCents: 0 });
const variantOrder = (legacyId: string, customerEmail: string, matchedVariantIds: string[]) => ({
    legacyId, name: `#${legacyId}`, customerEmail, financialStatus: "PAID", totalCents: 5000, totalRefundedCents: 0, cancelledAt: null, processedAt: null, discountCodes: [], matchedVariantIds,
});

beforeEach(() => {
    (mirror.incomeOrderLines as jest.Mock).mockResolvedValue([
        line("gid://shopify/Order/1042", "V1", "Robotics Fall"),
        line("gid://shopify/Order/1042", "T1", "T-shirt"),
    ]);
    (mirror.ordersByCustomerEmails as jest.Mock).mockResolvedValue([order("1042"), order("1001", { customerEmail: "PAT@example.com" })]);
    (mirror.ordersForVariants as jest.Mock).mockResolvedValue([
        variantOrder("1042", "pat@example.com", ["V1"]),
        variantOrder("1001", "pat@example.com", ["V1"]),
        variantOrder("1038", "sam@example.com", ["V1"]),
        variantOrder("1050", "lee@example.com", ["M26"]),
    ]);
});

it("withholds the checkout signature's value and lists only attributes present", async () => {
    const o = order("1042", {
        noteAttributes: [
            { key: "CheckMeIn_Checkout_Sig", value: "secret-signature" },
            { key: "Program_ID", value: "7" },
            { key: "utm_source", value: "mail" },
        ],
    });
    const panel = (await orderPanels([o])).get("1042")!;
    expect(panel.attributes).toEqual([{ key: "Program_ID", value: "7" }, { key: "CheckMeIn_Checkout_Sig", value: null }]);
    expect(JSON.stringify(panel)).not.toContain("secret-signature");
});

it("says what the app sells each line as", async () => {
    const panel = (await orderPanels([order("1042")])).get("1042")!;
    expect(panel.lines.map((l) => [l.title, l.sellsAs])).toEqual([["Robotics Fall", "Robotics"], ["T-shirt", null]]);
    expect(mirror.ordersForVariants).toHaveBeenCalledWith(expect.arrayContaining(["V1"]));
});

it("lists other orders from the same buyer or for the same product, newest first, not the order itself", async () => {
    const panel = (await orderPanels([order("1042")])).get("1042")!;
    expect(panel.relatedOrders.map((o) => [o.name, o.sameEmail, o.sameVariant])).toEqual([
        ["#1038", false, true],
        ["#1001", true, true],
    ]);
    expect(panel.customerEmail).toBe("pat@example.com");
});
