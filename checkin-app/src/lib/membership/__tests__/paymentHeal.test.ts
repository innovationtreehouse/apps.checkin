import { unlinkedPair, type LinkablePayment, type LinkableRequest } from "@/lib/membership/rules/paymentHeal";

const certified = (over: Partial<LinkablePayment> = {}): LinkablePayment => ({
    id: 10, kind: "PLAN_CERTIFIED", paying: true, planRequestId: null, refundSource: null, membershipYear: 2026, ...over,
});
const approved = (...ids: number[]): LinkableRequest[] => ids.map((id) => ({ id, year: 2026 }));
const none = new Set<number>();

describe("unlinkedPair", () => {
    it("links the only unlinked certified payment to the only approved request no payment names", () => {
        expect(unlinkedPair([certified()], approved(20), none)).toEqual({ paymentId: 10, requestId: 20 });
    });

    it("links beside a store payment and a payment already linked to another approval", () => {
        const payments = [certified(), certified({ id: 11, planRequestId: 21 }), certified({ id: 12, kind: "STORE_ORDER", paying: false })];
        expect(unlinkedPair(payments, approved(20, 21), new Set([21]))).toEqual({ paymentId: 10, requestId: 20 });
    });

    it("leaves an application with no unlinked certified payment", () => {
        expect(unlinkedPair([], approved(20), none)).toBeNull();
        expect(unlinkedPair([certified({ kind: "BOARD_GRANT" })], approved(20), none)).toBeNull();
    });

    it("leaves an application with two unlinked certified payments", () => {
        expect(unlinkedPair([certified(), certified({ id: 11 })], approved(20), none)).toBeNull();
    });

    it("leaves an application with no approved request no payment names", () => {
        expect(unlinkedPair([certified()], approved(), none)).toBeNull();
        expect(unlinkedPair([certified()], approved(20), new Set([20]))).toBeNull();
    });

    it("leaves an application with two approved requests no payment names", () => {
        expect(unlinkedPair([certified()], approved(20, 21), none)).toBeNull();
    });

    it("leaves a refunded certified payment", () => {
        expect(unlinkedPair([certified({ refundSource: "BOARD" })], approved(20), none)).toBeNull();
    });

    it("leaves a refunded certified payment beside an unrefunded one", () => {
        expect(unlinkedPair([certified({ refundSource: "BOARD" }), certified({ id: 11 })], approved(20), none)).toBeNull();
    });

    it("leaves a certified payment that does not pay its application", () => {
        expect(unlinkedPair([certified({ paying: false })], approved(20), none)).toBeNull();
    });

    it("leaves a certified payment whose year is not the approved request's", () => {
        expect(unlinkedPair([certified({ membershipYear: 2025 })], approved(20), none)).toBeNull();
        expect(unlinkedPair([certified()], [{ id: 20, year: 2027 }], none)).toBeNull();
    });

    it("leaves a certified payment with no year recorded", () => {
        expect(unlinkedPair([certified({ membershipYear: null })], approved(20), none)).toBeNull();
    });
});
