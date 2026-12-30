import { judgeMembershipOrder } from "@/lib/finance/reconcile/rules/membership";
import type { MirrorOrder } from "@/lib/shopifyRead/client";

const order = (over: Partial<MirrorOrder> = {}) => ({ legacyId: "77", financialStatus: "PAID", cancelledAt: null, totalRefundedCents: 0, ...over }) as MirrorOrder;

const paid = order();
const unpaid = order({ financialStatus: "PENDING" });
const unknown = order({ financialStatus: null });
const refunded = order({ financialStatus: "REFUNDED", totalRefundedCents: 10000 });
const voided = order({ financialStatus: "VOIDED" });
const cancelledUnpaid = order({ financialStatus: "PENDING", cancelledAt: new Date(0) });
const cancelledStillPaid = order({ cancelledAt: new Date(0) });
const refundedStillPaid = order({ totalRefundedCents: 400 });

const denied = { status: "DENIED", householdId: 3 };
const active = { status: "ACTIVE", householdId: 3 };

describe("on an application awaiting payment", () => {
    it.each([
        ["paid", paid, "check_item"],
        ["unpaid", unpaid, "ignore"],
        ["of unknown payment status", unknown, "ignore"],
        ["refunded", refunded, "reversed"],
        ["voided", voided, "reversed"],
        ["cancelled before it was paid", cancelledUnpaid, "reversed"],
        ["cancelled but still marked paid", cancelledStillPaid, "reversed"],
        ["part refunded but still marked paid", refundedStillPaid, "reversed"],
    ])("an order %s", (_name, o, outcome) => {
        expect(judgeMembershipOrder(o, true, null)).toEqual({ outcome });
    });

    it("leaves a denied household to the activation", () => {
        expect(judgeMembershipOrder(paid, true, denied)).toEqual({ outcome: "check_item" });
    });
});

describe("on an application not awaiting payment", () => {
    it.each([
        ["denied", denied, { outcome: "denied", householdId: 3 }],
        ["not denied", active, { outcome: "nothing_due" }],
        ["without a membership", null, { outcome: "nothing_due" }],
    ])("a paid order from a household %s", (_name, household, verdict) => {
        expect(judgeMembershipOrder(paid, false, household)).toEqual(verdict);
    });

    it.each([
        ["unpaid", unpaid],
        ["of unknown payment status", unknown],
        ["refunded", refunded],
        ["voided", voided],
        ["cancelled before it was paid", cancelledUnpaid],
        ["cancelled but still marked paid", cancelledStillPaid],
        ["part refunded but still marked paid", refundedStillPaid],
    ])("ignores an order %s, whatever the household", (_name, o) => {
        for (const household of [denied, active, null]) expect(judgeMembershipOrder(o, false, household)).toEqual({ outcome: "ignore" });
    });
});
