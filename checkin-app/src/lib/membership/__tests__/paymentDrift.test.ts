import {
    approvalUnlinked,
    classifyApplicationMoney,
    classifyPaymentRow,
    payingRowsKey,
    payingRowsOverOne,
    sharedOrders,
    type MoneyApplication,
    type PaymentRow,
    type PlanRequestRow,
} from "@/lib/membership/paymentDrift";
import { PAYMENT_DRIFT_CLASSES, driftClass, onProblems } from "@/lib/lifecycleDriftClasses";

const T = new Date("2026-11-01T12:00:00Z");

/** A paid application held for its check, no plan asked for. */
const paid: MoneyApplication = { id: 1, status: "PENDING_BG_CLEARANCE", paidAt: T, refundOwedAt: null, isPaymentPlanRequested: false, scholarshipRequestKind: null };

/** Its paying store row. */
const paying: PaymentRow = {
    id: 10, processId: 1, kind: "STORE_ORDER", shopifyOrderId: "o-1", membershipYear: 2026, recordedAt: new Date(T.getTime()),
    planRequestId: null, paying: true, refundOwedAt: null, refundSource: null,
};

const openRequest: PlanRequestRow = { id: 20, processId: 1, kind: "SCHOLARSHIP", outcome: null };

describe("classifyApplicationMoney", () => {
    it("finds nothing on an application whose rows agree", () => {
        expect(classifyApplicationMoney(paid, [paying], [])).toEqual([]);
        expect(classifyApplicationMoney({ ...paid, paidAt: null }, [], [])).toEqual([]);
        const asked = { ...paid, paidAt: null, status: "PENDING_PAYMENT" as const, isPaymentPlanRequested: true, scholarshipRequestKind: "SCHOLARSHIP" as const };
        expect(classifyApplicationMoney(asked, [], [openRequest])).toEqual([]);
    });

    it.each<[string, MoneyApplication, PaymentRow[]]>([
        ["paid with no paying row", paid, []],
        ["paid while its paying row is refunded", paid, [{ ...paying, refundSource: "STORE" }]],
        ["paid at another time than its row", paid, [{ ...paying, recordedAt: new Date(0) }]],
        ["unpaid with a paying row", { ...paid, paidAt: null }, [paying]],
    ])("payment-paid-at: %s", (_, app, rows) => {
        expect(classifyApplicationMoney(app, rows, [])).toEqual(["payment-paid-at"]);
    });

    it("payment-refund-owed-at: owed on the application, not on its paying row", () => {
        expect(classifyApplicationMoney({ ...paid, refundOwedAt: T }, [paying], [])).toEqual(["payment-refund-owed-at"]);
        expect(classifyApplicationMoney(paid, [{ ...paying, refundOwedAt: T }], [])).toEqual(["payment-refund-owed-at"]);
    });

    it("leaves an application with two unrefunded paying rows to payment-two-paying-rows", () => {
        const two = [paying, { ...paying, id: 11, shopifyOrderId: "o-2" }];
        expect(classifyApplicationMoney(paid, two, [])).toEqual([]);
        expect(classifyApplicationMoney({ ...paid, refundOwedAt: T }, two, [])).toEqual([]);
    });

    it("compares a closed application only on its plan request", () => {
        expect(classifyApplicationMoney({ ...paid, status: "ARCHIVED" }, [], [])).toEqual([]);
    });

    it.each<[string, MoneyApplication, PlanRequestRow[]]>([
        ["flag set, no open request", { ...paid, isPaymentPlanRequested: true, scholarshipRequestKind: "SCHOLARSHIP" }, []],
        ["no flag, an open request", paid, [openRequest]],
        ["another kind on the request", { ...paid, isPaymentPlanRequested: true, scholarshipRequestKind: "PAYMENT_PLAN" }, [openRequest]],
        ["two open requests", { ...paid, isPaymentPlanRequested: true, scholarshipRequestKind: "SCHOLARSHIP" }, [openRequest, { ...openRequest, id: 21 }]],
    ])("payment-plan-request: %s", (_, app, requests) => {
        expect(classifyApplicationMoney(app, [paying], requests)).toEqual(["payment-plan-request"]);
    });
});

describe("classifyPaymentRow", () => {
    it("finds nothing on a complete row", () => {
        expect(classifyPaymentRow(paying)).toEqual([]);
    });

    it("payment-refund-unknown, once, whatever else the row lacks", () => {
        expect(classifyPaymentRow({ ...paying, refundSource: "UNKNOWN", membershipYear: null, recordedAt: null })).toEqual(["payment-refund-unknown"]);
    });

    it("payment-missing-year-or-time", () => {
        expect(classifyPaymentRow({ ...paying, membershipYear: null })).toEqual(["payment-missing-year-or-time"]);
        expect(classifyPaymentRow({ ...paying, recordedAt: null })).toEqual(["payment-missing-year-or-time"]);
    });

    it("payment-grant-as-certified: a certified row its application never settled as one", () => {
        const certified = { ...paying, kind: "PLAN_CERTIFIED" as const, shopifyOrderId: null };
        expect(classifyPaymentRow(certified, { certifiedSettle: false, duplicateResolved: false })).toEqual(["payment-grant-as-certified"]);
        expect(classifyPaymentRow(certified, { certifiedSettle: true, duplicateResolved: false })).toEqual([]);
        expect(classifyPaymentRow({ ...certified, planRequestId: 20 }, { certifiedSettle: false, duplicateResolved: false })).toEqual([]);
    });

    it("info-duplicate-resolved-unrefunded: a duplicate kept after its problem was resolved", () => {
        const duplicate = { ...paying, paying: false };
        expect(classifyPaymentRow(duplicate, { certifiedSettle: true, duplicateResolved: true })).toEqual(["info-duplicate-resolved-unrefunded"]);
        expect(classifyPaymentRow({ ...duplicate, refundSource: "PAYMENT_EXCEPTION" }, { certifiedSettle: true, duplicateResolved: true })).toEqual([]);
        expect(classifyPaymentRow({ ...duplicate, refundOwedAt: T }, { certifiedSettle: true, duplicateResolved: true })).toEqual([]);
    });
});

describe("approvalUnlinked and sharedOrders", () => {
    it("flags an approval no payment row names", () => {
        const approved = { ...openRequest, outcome: "APPROVED" as const };
        expect(approvalUnlinked(approved, [paying])).toBe(true);
        expect(approvalUnlinked(approved, [{ ...paying, planRequestId: 20 }])).toBe(false);
        expect(approvalUnlinked(approved, [{ ...paying, processId: 2, planRequestId: 20 }])).toBe(true);
        expect(approvalUnlinked({ ...openRequest, outcome: "REFUSED" }, [])).toBe(false);
    });

    it("finds an order held by two rows", () => {
        const other = { ...paying, id: 11, processId: 2 };
        expect([...sharedOrders([paying, other, { ...paying, id: 12, shopifyOrderId: null }]).keys()]).toEqual(["o-1"]);
        expect(sharedOrders([paying]).size).toBe(0);
    });
});

describe("payingRowsOverOne and payingRowsKey", () => {
    const second = { ...paying, id: 11, shopifyOrderId: "o-2" };

    it("finds an application with two unrefunded paying rows", () => {
        expect([...payingRowsOverOne([paying, second]).entries()]).toEqual([[1, [paying, second]]]);
    });

    it.each<[string, PaymentRow[]]>([
        ["a single paying row", [paying]],
        ["one refunded and one unrefunded", [paying, { ...second, refundSource: "STORE" }]],
        ["one paying and one not", [paying, { ...second, paying: false }]],
        ["paying rows on two applications", [paying, { ...second, processId: 2 }]],
    ])("finds nothing with %s", (_, rows) => {
        expect(payingRowsOverOne(rows).size).toBe(0);
    });

    it("keys the line by application and its paying rows, and says when the application is closed", () => {
        expect(payingRowsKey(1, "PENDING_BG_CLEARANCE", [paying, second])).toBe("process 1, payments 10, 11");
        expect(payingRowsKey(1, "ARCHIVED", [paying, second])).toBe("process 1 (closed), payments 10, 11");
    });
});

it("routes every gate class to Problems and the information class off it", () => {
    for (const [name, cls] of Object.entries(PAYMENT_DRIFT_CLASSES)) {
        expect(driftClass(name)).toBe(cls);
        expect(onProblems(cls.tier)).toBe(cls.tier === "gate");
    }
});
