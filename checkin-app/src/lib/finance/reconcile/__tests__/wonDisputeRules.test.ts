import { disputeRefusal, ledgerRefusal, reclears, storeRefusal } from "@/lib/finance/reconcile/rules/wonDispute";

const NOT_OPEN = { status: 409, message: "No open payment exception with that ID" };
const NOT_A_DISPUTE = { status: 409, message: "Only a chargeback on a store order can be cleared as a won dispute." };
const NOT_CONNECTED = { status: 503, message: "The store's payment records are not connected, so the dispute's outcome cannot be checked." };
const NOT_RETURNED = { status: 409, message: "The store's payment records do not show this dispute's money returned yet. Wait for the next sync, or check the dispute in Shopify." };
const UNREADABLE = { status: 503, message: "The store could not be asked about this order. Try again shortly." };
const REVERSED = { status: 409, message: "The store shows this order refunded or cancelled, so the dispute's win does not release it. Record the refund instead." };
const PAID_SINCE = { status: 409, message: "A payment on this order was recorded while you were looking. Reload and try again." };
const NOT_CHARGEBACK_ROW = { status: 409, message: "This order was refunded or cancelled; only a dispute can be cleared." };
const OTHER_PROBLEM = { status: 409, message: "This order has an open refund or cancellation problem. Settle that one first." };

describe("disputeRefusal", () => {
    const dispute = { kind: "CHARGEBACK", status: "OPEN", shopifyOrderId: "9" } as const;

    it.each([
        ["an open dispute", dispute, null],
        ["an acknowledged dispute", { ...dispute, status: "ACKNOWLEDGED" as const }, null],
        ["no problem", null, NOT_OPEN],
        ["a resolved dispute", { ...dispute, status: "RESOLVED" as const }, NOT_OPEN],
        ["another kind of problem", { ...dispute, kind: "REFUND" as const }, NOT_A_DISPUTE],
        ["a dispute with no order", { ...dispute, shopifyOrderId: null }, NOT_A_DISPUTE],
        ["a dispute with a blank order", { ...dispute, shopifyOrderId: "" }, NOT_A_DISPUTE],
        ["a resolved problem of another kind: resolved is judged first", { kind: "REFUND" as const, status: "RESOLVED" as const, shopifyOrderId: null }, NOT_OPEN],
    ])("%s", (_label, exception, refusal) => {
        expect(disputeRefusal(exception)).toEqual(refusal);
    });
});

describe("storeRefusal", () => {
    it.each([
        ["money returned, order not asked about yet", { returned: true }, null],
        ["money returned, order not reversed", { returned: true, live: null }, null],
        ["payment records not connected", { returned: null }, NOT_CONNECTED],
        ["money not returned", { returned: false }, NOT_RETURNED],
        ["order unreadable", { returned: true, live: "UNREADABLE" as const }, UNREADABLE],
        ["order refunded", { returned: true, live: "REFUND" as const }, REVERSED],
        ["order cancelled", { returned: true, live: "CANCELLED" as const }, REVERSED],
        ["not connected, before an unreadable order", { returned: null, live: "UNREADABLE" as const }, NOT_CONNECTED],
        ["not returned, before a refunded order", { returned: false, live: "REFUND" as const }, NOT_RETURNED],
    ])("%s", (_label, answers, refusal) => {
        expect(storeRefusal(answers)).toEqual(refusal);
    });
});

describe("ledgerRefusal", () => {
    const clear = { paidSince: 0, ledger: { kind: "CHARGEBACK" }, otherProblems: 0 };

    it.each([
        ["a dispute's ledger row", clear, null],
        ["no ledger row", { ...clear, ledger: null }, null],
        ["a payment recorded since the first read", { ...clear, paidSince: 1 }, PAID_SINCE],
        ["a row first recorded as a refund", { ...clear, ledger: { kind: "REFUND" } }, NOT_CHARGEBACK_ROW],
        ["a row that names no kind", { ...clear, ledger: { kind: null } }, NOT_CHARGEBACK_ROW],
        ["an open refund or cancellation problem", { ...clear, otherProblems: 1 }, OTHER_PROBLEM],
        ["an open refund or cancellation problem with no ledger row", { ...clear, ledger: null, otherProblems: 2 }, OTHER_PROBLEM],
        ["everything wrong: the new payment first", { paidSince: 1, ledger: { kind: "REFUND" }, otherProblems: 1 }, PAID_SINCE],
        ["a refund row before an open problem", { ...clear, ledger: { kind: "REFUND" }, otherProblems: 1 }, NOT_CHARGEBACK_ROW],
    ])("%s", (_label, facts, refusal) => {
        expect(ledgerRefusal(facts)).toEqual(refusal);
    });
});

describe("reclears", () => {
    const stamp = new Date("2099-11-20T00:00:00Z");

    it.each([
        ["held with a clearance stamp", "PENDING_BG_CLEARANCE" as const, stamp, true],
        ["held with no stamp", "PENDING_BG_CLEARANCE" as const, null, false],
        ["active with a stamp", "ACTIVE" as const, stamp, false],
        ["active with no stamp", "ACTIVE" as const, null, false],
    ])("%s", (_label, status, bgClearedAt, expected) => {
        expect(reclears({ status, bgClearedAt })).toBe(expected);
    });
});
