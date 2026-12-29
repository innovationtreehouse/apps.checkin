import type { Prisma } from "@/generated/prisma/client";
import { historyOf, refundToRecord, requestClosing, settleOf, type AuditRow } from "@/lib/membership/rules/paymentHeal";

const day = (n: number) => new Date(Date.UTC(2099, 2, n));
const now = day(28);
const BOARD = { actorId: 7, actorSystem: null };
const STORE = { actorId: 0, actorSystem: "webhook:shopify-refund" };

/** An audit row whose id is the day it was written. */
const audit = (n: number, newData: Prisma.JsonValue, over: Partial<AuditRow> = {}): AuditRow => ({
    id: n, timestamp: day(n), ...BOARD, oldData: {}, newData, ...over,
});

const certified = { via: "manual", appliesToYear: 2099, certificationNote: "Board vote" };

describe("settleOf", () => {
    it("reads a store payment", () => {
        const store = { actorId: 0, actorSystem: "webhook:shopify-order" };
        expect(settleOf(audit(1, { via: "payment", status: "ACTIVE" }, store))).toEqual({ at: day(1), kind: "STORE_ORDER", actor: store, year: null, note: null, approval: false });
    });

    it("reads a Board grant", () => {
        expect(settleOf(audit(1, { ...certified, grantedYear: 2099 }))).toEqual({ at: day(1), kind: "BOARD_GRANT", actor: BOARD, year: 2099, note: "Board vote", approval: false });
    });

    it("reads a certified plan, and whether it approved a request", () => {
        expect(settleOf(audit(1, certified))).toEqual({ at: day(1), kind: "PLAN_CERTIFIED", actor: BOARD, year: 2099, note: "Board vote", approval: false });
        expect(settleOf(audit(1, { ...certified, paymentPlanApproved: true }))).toMatchObject({ kind: "PLAN_CERTIFIED", approval: true });
    });

    it.each<[string, Prisma.JsonValue]>([
        ["a settle with no membership item", { via: "payment", noMembershipItem: true }],
        ["a settle that names its missing item as false", { via: "payment", noMembershipItem: false }],
        ["an unrelated row", { status: "PENDING_PAYMENT" }],
        ["a row with no data", null],
    ])("reads no money from %s", (_label, newData) => {
        expect(settleOf(audit(1, newData))).toBeNull();
    });
});

describe("historyOf", () => {
    const refunded = { refundRecorded: true, reason: "Moved away" };

    it("takes a refund's kind from the settle before it", () => {
        const { settles, refunds } = historyOf([
            audit(1, certified),
            audit(2, refunded, { oldData: { paidAt: day(1).toISOString() } }),
            audit(3, { via: "payment" }),
        ]);
        expect(settles.map((s) => s.kind)).toEqual(["PLAN_CERTIFIED", "STORE_ORDER"]);
        expect(refunds).toEqual([{
            id: 2, at: day(2), orderId: null, paidAt: day(1), actor: BOARD, source: "BOARD", reason: "Moved away", kind: "PLAN_CERTIFIED", settle: settles[0],
        }]);
    });

    it("takes the latest settle when there are several", () => {
        const { settles, refunds } = historyOf([audit(1, { via: "payment" }), audit(2, { ...certified, grantedYear: 2099 }), audit(3, refunded, { oldData: { shopifyOrderId: "A" } })]);
        expect(refunds[0]).toMatchObject({ kind: "BOARD_GRANT", orderId: "A", settle: settles[1] });
    });

    it("tells a refund with no settle before it by whether it names an order", () => {
        const { settles, refunds } = historyOf([
            audit(1, { refundRecorded: true }, { ...STORE, oldData: { shopifyOrderId: "A", paidAt: day(1).toISOString() } }),
            audit(2, refunded, { oldData: { shopifyOrderId: null, paidAt: null } }),
        ]);
        expect(settles).toEqual([]);
        expect(refunds).toEqual([
            { id: 1, at: day(1), orderId: "A", paidAt: day(1), actor: STORE, source: "STORE", reason: null, kind: "STORE_ORDER", settle: undefined },
            { id: 2, at: day(2), orderId: null, paidAt: null, actor: BOARD, source: "BOARD", reason: "Moved away", kind: "PLAN_CERTIFIED", settle: undefined },
        ]);
    });

    it("records nothing for rows that move no money", () => {
        expect(historyOf([audit(1, { status: "PENDING_PAYMENT" }), audit(2, { refundRecorded: false })])).toEqual({ settles: [], refunds: [] });
    });
});

describe("refundToRecord", () => {
    const refund = (n: number, oldData: Prisma.JsonObject) => audit(n, { refundRecorded: true }, { oldData });
    const { refunds } = historyOf([
        refund(3, { shopifyOrderId: "A", paidAt: day(1).toISOString() }),
        refund(4, { shopifyOrderId: "B", paidAt: day(2).toISOString() }),
        refund(5, { shopifyOrderId: "B", paidAt: day(2).toISOString() }),
        refund(6, {}),
    ]);
    const row = (recordedAt: Date | null, shopifyOrderId: string | null = null) => ({ recordedAt, shopifyOrderId });

    it("finds the first refund of a payment made at the row's time", () => {
        expect(refundToRecord([row(day(2))], null, refunds)?.id).toBe(4);
        expect(refundToRecord([row(day(2))], day(9), refunds)?.id).toBe(4);
    });

    it("finds the refund of the row's order when no time matches", () => {
        expect(refundToRecord([row(day(8), "B")], null, refunds)?.id).toBe(4);
    });

    it("takes the earliest refund that matches either way", () => {
        expect(refundToRecord([row(day(2), "A")], null, refunds)?.id).toBe(3);
    });

    it("matches a row with no time to a refund with none", () => {
        expect(refundToRecord([row(null)], day(9), refunds)?.id).toBe(6);
    });

    it.each<[string, ReturnType<typeof row>[], Date | null]>([
        ["the row's time is the application's", [row(day(2), "B")], day(2)],
        ["neither the row nor the application has a time", [row(null)], null],
        ["two rows pay", [row(day(1), "A"), row(day(2), "B")], null],
        ["no row pays", [], null],
        ["no refund matches the row", [row(day(8), "C")], null],
        ["the row has no order and no refund matches its time", [row(day(8))], null],
    ])("finds none when %s", (_label, paying, paidAt) => {
        expect(refundToRecord(paying, paidAt, refunds)).toBeNull();
    });
});

describe("requestClosing", () => {
    const approved = { paymentPlanApproved: true, isPaymentPlanRequested: false, status: "ACTIVE", certificationNote: "Board vote" };
    const refused = { paymentPlanDenied: true, isPaymentPlanRequested: false, certificationNote: "not kept" };
    const byNobody = { outcome: "WITHDRAWN", decidedBy: null, decidedAt: now, reason: null };

    it("closes as approved, with the certification note", () => {
        expect(requestClosing([audit(5, approved)], day(4), null, now)).toEqual({ outcome: "APPROVED", decidedBy: BOARD, decidedAt: day(5), reason: "Board vote" });
        expect(requestClosing([audit(5, { paymentPlanApproved: true })], day(4), null, now)).toMatchObject({ outcome: "APPROVED", reason: null });
    });

    it("closes as refused, with no reason", () => {
        expect(requestClosing([audit(5, refused)], day(4), null, now)).toEqual({ outcome: "REFUSED", decidedBy: BOARD, decidedAt: day(5), reason: null });
    });

    it("takes the latest decision, over any row that ended the request without one", () => {
        const audits = [audit(5, { isPaymentPlanRequested: false }), audit(6, refused), audit(7, approved), audit(8, { status: "ARCHIVED" })];
        expect(requestClosing(audits, day(4), null, now)).toMatchObject({ outcome: "APPROVED", decidedAt: day(7) });
    });

    it.each<[string, Prisma.JsonValue]>([
        ["a cleared flag", { isPaymentPlanRequested: false }],
        ["a refund", { refundRecorded: true }],
        ["a move off the payment step", { status: "ARCHIVED", certificationNote: "not kept" }],
    ])("closes as withdrawn at the first row that ended it: %s", (_label, newData) => {
        const audits = [audit(5, { status: "PENDING_PAYMENT" }), audit(6, { isPaymentPlanRequested: true }), audit(7, newData, STORE), audit(8, { status: "ACTIVE" })];
        expect(requestClosing(audits, day(4), null, now)).toEqual({ outcome: "WITHDRAWN", decidedBy: STORE, decidedAt: day(7), reason: null });
    });

    it("counts a row written as the request opened, and none before it", () => {
        expect(requestClosing([audit(4, refused)], day(4), null, now)).toMatchObject({ outcome: "REFUSED", decidedAt: day(4) });
        expect(requestClosing([audit(3, refused)], day(4), null, now)).toEqual(byNobody);
    });

    it("leaves an earlier request's decision to that request", () => {
        expect(requestClosing([audit(5, approved)], day(4), day(5), now)).toEqual(byNobody);
        expect(requestClosing([audit(5, approved), audit(6, refused)], day(4), day(5), now)).toMatchObject({ outcome: "REFUSED", decidedAt: day(6) });
    });

    it("closes as withdrawn now, by nobody, when no row ended it", () => {
        expect(requestClosing([], day(4), null, now)).toEqual(byNobody);
        expect(requestClosing([audit(5, { status: "PENDING_PAYMENT" })], day(4), null, now)).toEqual(byNobody);
    });
});
