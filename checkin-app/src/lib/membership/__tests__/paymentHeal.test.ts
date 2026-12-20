import { unlinkedPair, type LinkablePayment } from "@/lib/membership/paymentHeal";

const certified = (over: Partial<LinkablePayment> = {}): LinkablePayment => ({
    id: 10, kind: "PLAN_CERTIFIED", paying: true, planRequestId: null, refundSource: null, ...over,
});
const none = new Set<number>();

describe("unlinkedPair", () => {
    it("links the only unlinked certified payment to the only approved request no payment names", () => {
        expect(unlinkedPair([certified()], [20], none)).toEqual({ paymentId: 10, requestId: 20 });
    });

    it("links beside a store payment and a payment already linked to another approval", () => {
        const payments = [certified(), certified({ id: 11, planRequestId: 21 }), certified({ id: 12, kind: "STORE_ORDER", paying: false })];
        expect(unlinkedPair(payments, [20, 21], new Set([21]))).toEqual({ paymentId: 10, requestId: 20 });
    });

    it("leaves an application with no unlinked certified payment", () => {
        expect(unlinkedPair([], [20], none)).toBeNull();
        expect(unlinkedPair([certified({ kind: "BOARD_GRANT" })], [20], none)).toBeNull();
    });

    it("leaves an application with two unlinked certified payments", () => {
        expect(unlinkedPair([certified(), certified({ id: 11 })], [20], none)).toBeNull();
    });

    it("leaves an application with no approved request no payment names", () => {
        expect(unlinkedPair([certified()], [], none)).toBeNull();
        expect(unlinkedPair([certified()], [20], new Set([20]))).toBeNull();
    });

    it("leaves an application with two approved requests no payment names", () => {
        expect(unlinkedPair([certified()], [20, 21], none)).toBeNull();
    });

    it("leaves a refunded certified payment", () => {
        expect(unlinkedPair([certified({ refundSource: "BOARD" })], [20], none)).toBeNull();
    });

    it("leaves a refunded certified payment beside an unrefunded one", () => {
        expect(unlinkedPair([certified({ refundSource: "BOARD" }), certified({ id: 11 })], [20], none)).toBeNull();
    });

    it("leaves a certified payment that does not pay its application", () => {
        expect(unlinkedPair([certified({ paying: false })], [20], none)).toBeNull();
    });
});
