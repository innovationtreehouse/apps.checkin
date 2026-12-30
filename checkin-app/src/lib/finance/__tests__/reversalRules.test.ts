import { judgeMembershipPayment, restockedSeats, underSeatedOrders } from "@/lib/finance/reconcile/rules/reversals";
import type { MirrorOrder } from "@/lib/shopifyRead/client";

const order = (over: Partial<MirrorOrder> = {}) => ({
    orderGid: "gid://shopify/Order/1", legacyId: "1", financialStatus: "PAID", cancelledAt: null, totalCents: 1000, totalRefundedCents: 0, discountCodes: [], ...over,
}) as MirrorOrder;
const item = { membershipLineDropped: false, volunteerCode: "VOL", isVolunteerFamily: false };

describe("judgeMembershipPayment", () => {
    it("finds nothing on a paid order", () => {
        expect(judgeMembershipPayment("ACTIVE", order(), undefined, item)).toBeNull();
    });

    it("puts a reversal over a dropped item, and a dropped item over a volunteer code", () => {
        const o = order({ discountCodes: ["vol"] });
        expect(judgeMembershipPayment("ACTIVE", o, 1, { ...item, membershipLineDropped: true })).toMatchObject({ kind: "CHARGEBACK", evidence: "refunded=0;disputes=1;cancelled=" });
        expect(judgeMembershipPayment("ACTIVE", o, undefined, { ...item, membershipLineDropped: true })).toMatchObject({ kind: "AMOUNT_MISMATCH", evidence: undefined });
        expect(judgeMembershipPayment("ACTIVE", o, undefined, item)).toMatchObject({ kind: "DISCOUNT_UNAUTHORIZED", verdict: "RAISE" });
        expect(judgeMembershipPayment("BLOCKED", o, undefined, item)).toBeNull();
    });

    it("tells the Board at once when the application still waits on its check", () => {
        expect(judgeMembershipPayment("PENDING_BG_CLEARANCE", order({ cancelledAt: new Date(0) }), undefined, item)).toMatchObject({ kind: "CANCELLED", verdict: "CRITICAL" });
    });

    it("expects a full refund on a blocked application, and raises a partial one", () => {
        expect(judgeMembershipPayment("BLOCKED", order({ financialStatus: "REFUNDED", totalRefundedCents: 1000 }), undefined, item)).toMatchObject({ kind: "REFUND", verdict: "EXPECTED" });
        expect(judgeMembershipPayment("BLOCKED", order({ financialStatus: "PARTIALLY_REFUNDED", totalRefundedCents: 400 }), undefined, item))
            .toMatchObject({ kind: "REFUND", verdict: "RAISE", evidence: "refunded=400;disputes=0;cancelled=" });
    });
});

it("underSeatedOrders lists an order paying for fewer seats than its holders, and leaves out one with no seat evidence", () => {
    const orders = new Map([["1", order()], ["2", order({ orderGid: "g2" })]]);
    const enrolls = [{ programId: 5, personId: 8, shopifyOrderId: "1" }, { programId: 5, personId: 9, shopifyOrderId: "1" }, { programId: 5, personId: 7, shopifyOrderId: "2" }];
    const variants = new Map([[5, new Set(["v"])]]);
    const line = (orderGid: string, variantId: string | null, currentQuantity: number) => ({ orderGid, variantId, currentQuantity });
    expect(underSeatedOrders(enrolls, orders, [line(order().orderGid, "v", 1), line("g2", null, 0)], variants)).toEqual([{ orderId: "1", programId: 5, personIds: [8, 9], seats: 1 }]);
    expect(underSeatedOrders(enrolls, orders, [line(order().orderGid, "v", 2)], variants)).toEqual([]);
});

describe("restockedSeats", () => {
    it("names everyone on the order when every seat came back", () => {
        expect(restockedSeats([{ quantity: 2, lineQuantity: 2 }], 2, 2, [8, 9])).toEqual({ returned: 2, named: [8, 9] });
    });

    it("otherwise names only the people of a fully restocked line", () => {
        const lines = [{ quantity: 1, lineQuantity: 1, personIds: [8] }, { quantity: 1, lineQuantity: 2, personIds: [9, 10] }];
        expect(restockedSeats(lines, 2, 3, [8, 9, 10])).toEqual({ returned: 1, named: [8] });
    });
});
