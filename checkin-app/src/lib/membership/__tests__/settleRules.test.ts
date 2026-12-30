import { certificationNoteOf, membershipPrice, paidYearOf, paymentKind, paymentLanding, settledAudit, settledStep, type LandingFacts, type PaymentLanding, type SettleOpts } from "@/lib/membership/rules/settlePayment";
import { HOUSEHOLD_CHANGED } from "@/lib/membership/grantRefusals";

const today = new Date("2099-03-01T00:00:00Z");
const waiting = { status: "PENDING_PAYMENT", paidAt: null, isPaymentPlanRequested: false, paymentPlanYear: null };
const manual: SettleOpts = { via: "manual", actorId: 1 };

describe("paidYearOf", () => {
    it("takes a store order's own year, whatever step the application is at", () => {
        expect(paidYearOf({ ...waiting, status: "BLOCKED" }, 2099, "DENIED", { via: "payment", appliesToYear: 2100 }, today)).toEqual({ ok: true, paidYear: 2100, appliedForYear: 2099, yearMismatch: false });
        expect(paidYearOf(waiting, 2099, "NONE", { via: "payment", appliesToYear: null }, today)).toMatchObject({ paidYear: 2099 });
    });

    it("refuses a Board-named year other than the application's until it is acknowledged", () => {
        const named = { ...manual, appliesToYear: 2100 };
        expect(paidYearOf(waiting, 2099, "NONE", named, today)).toEqual({
            ok: false,
            message: "This application is for 2099-2100. You are recording a payment for 2100-2101. Confirm the year doesn't match the application to continue.",
        });
        expect(paidYearOf(waiting, 2099, "NONE", { ...named, acknowledgeYearMismatch: true }, today)).toEqual({ ok: true, paidYear: 2100, appliedForYear: 2099, yearMismatch: true });
    });

    it("records no mismatch when the acknowledged year is the application's own", () => {
        expect(paidYearOf(waiting, 2099, "NONE", { ...manual, appliesToYear: 2099, acknowledgeYearMismatch: true }, today)).toMatchObject({ ok: true, yearMismatch: false });
    });

    describe("deciding a payment-plan request", () => {
        const decide = { ...manual, requireRequested: true, boundary: null };
        const asked = { ...waiting, isPaymentPlanRequested: true, paymentPlanYear: 2100 };

        it("certifies the year the request asked for, with no mismatch", () => {
            expect(paidYearOf(asked, 2099, "NONE", decide, today)).toEqual({ ok: true, paidYear: 2100, appliedForYear: 2099, yearMismatch: false });
        });

        it("refuses a request that is closed, has no year, or is for an ended year", () => {
            const noRequest = { ok: false, message: "No pending payment-plan request" };
            expect(paidYearOf(waiting, 2099, "NONE", decide, today)).toEqual(noRequest);
            expect(paidYearOf({ ...asked, status: "BLOCKED" }, 2099, "NONE", decide, today)).toEqual(noRequest);
            expect(paidYearOf({ ...asked, paymentPlanYear: null }, 2099, "NONE", decide, today)).toEqual({ ok: false, message: "This request has no membership year. Deny it; the family can ask again." });
            const ended = paidYearOf({ ...asked, paymentPlanYear: 2097 }, 2097, "NONE", { ...decide, boundary: new Date("2099-01-01T00:00:00Z") }, today);
            expect(ended).toMatchObject({ ok: false, message: expect.stringContaining("which has ended") });
        });
    });

    it.each([
        ["already paid", { ...waiting, paidAt: today }, "NONE" as const, manual, "This application is already paid."],
        ["not awaiting payment", { ...waiting, status: "BLOCKED" }, "NONE" as const, manual, "This application is not awaiting payment."],
        ["on a denied household", waiting, "DENIED" as const, manual, "This household is denied. Restore it before recording a payment."],
        ["on a household that changed", waiting, "ACTIVE" as const, { ...manual, expectedHouseholdStatus: "NONE" as const }, HOUSEHOLD_CHANGED],
    ])("refuses a certify %s", (_label, process, household, opts, message) => {
        expect(paidYearOf(process, 2099, household, opts, today)).toEqual({ ok: false, message });
    });

    it("gives the first refusal that applies: the year, then paid, then the step, then the household", () => {
        const wrong = { ...waiting, status: "ACTIVE", paidAt: today };
        const opts = { ...manual, appliesToYear: 2100, expectedHouseholdStatus: "NONE" as const };
        const acknowledged = { ...opts, acknowledgeYearMismatch: true };
        expect(paidYearOf(wrong, 2099, "DENIED", opts, today)).toMatchObject({ message: expect.stringContaining("You are recording a payment for") });
        expect(paidYearOf(wrong, 2099, "DENIED", acknowledged, today)).toMatchObject({ message: "This application is already paid." });
        expect(paidYearOf({ ...wrong, paidAt: null }, 2099, "DENIED", acknowledged, today)).toMatchObject({ message: "This application is not awaiting payment." });
        expect(paidYearOf(waiting, 2099, "DENIED", acknowledged, today)).toMatchObject({ message: "This household is denied. Restore it before recording a payment." });
    });
});

describe("paymentLanding", () => {
    const store: SettleOpts = { via: "payment", shopifyOrderId: "order-1", hasMembershipItem: true };
    const noItem = { ...store, hasMembershipItem: false };
    const application = { id: 7, status: "PENDING_PAYMENT", paidAt: null, shopifyOrderId: null };
    const facts: LandingFacts = { process: application, open: true, household: "NONE", recorded: null, reversed: false };
    const owedHere = { processId: 7, paying: false, refundOwedAt: today };
    const at = (process: Partial<LandingFacts["process"]>, rest: Partial<LandingFacts> = {}): LandingFacts => ({ ...facts, ...rest, process: { ...application, ...process } });

    it.each<[string, LandingFacts, SettleOpts, PaymentLanding]>([
        ["the application's own order again", at({ shopifyOrderId: "order-1" }), store, { outcome: "noop" }],
        ["its own order on a denied household, reversed since", at({ shopifyOrderId: "order-1" }, { household: "DENIED", recorded: owedHere, reversed: true }), store, { outcome: "noop" }],
        ["an order recorded on another application", at({}, { recorded: { ...owedHere, processId: 8 } }), store, { outcome: "noop" }],
        ["an order recorded on another application, household denied", at({}, { household: "DENIED", recorded: { ...owedHere, processId: 8 } }), store, { outcome: "noop" }],
        ["an order already owed back to a denied household", at({}, { household: "DENIED", recorded: owedHere }), store, { outcome: "denied", recordOwed: false }],
        ["an order already owed back to a denied household, reversed since", at({}, { household: "DENIED", recorded: owedHere, reversed: true }), store, { outcome: "denied", recordOwed: false }],
        ["an order owed back to a household no longer denied", at({}, { recorded: owedHere }), store, { outcome: "noop" }],
        ["a recorded order that pays, household denied", at({}, { household: "DENIED", recorded: { ...owedHere, paying: true } }), store, { outcome: "noop" }],
        ["a recorded order with no refund owed, household denied", at({}, { household: "DENIED", recorded: { ...owedHere, refundOwedAt: null } }), store, { outcome: "noop" }],
        ["a reversed order", at({}, { reversed: true }), store, { outcome: "refunded" }],
        ["a reversed order on a denied household", at({}, { household: "DENIED", reversed: true }), store, { outcome: "refunded" }],
        ["a reversed order on a paid application", at({ paidAt: today }, { reversed: true }), store, { outcome: "refunded" }],
        ["a new order on a denied household", at({}, { household: "DENIED" }), store, { outcome: "denied", recordOwed: true }],
        ["a new order without the item on a denied household", at({}, { household: "DENIED" }), noItem, { outcome: "denied", recordOwed: true }],
        ["a new order on a denied household already paid", at({ status: "PENDING_BG_CLEARANCE", paidAt: today, shopifyOrderId: "order-0" }, { household: "DENIED" }), store, { outcome: "denied", recordOwed: true }],
        ["a new order on a denied household's closed application", at({ status: "ARCHIVED" }, { household: "DENIED", open: false }), store, { outcome: "denied", recordOwed: false }],
        ["a payment with no order on a denied household", at({}, { household: "DENIED" }), { via: "payment" }, { outcome: "denied", recordOwed: false }],
        ["a second order on a paid application", at({ status: "PENDING_BG_CLEARANCE", paidAt: today, shopifyOrderId: "order-0" }), store, { outcome: "nothing_due" }],
        ["a second order on a paid, blocked application", at({ status: "BLOCKED", paidAt: today }), noItem, { outcome: "nothing_due" }],
        ["an order on an active application with no paid date", at({ status: "ACTIVE" }), store, { outcome: "nothing_due" }],
        ["an order on a blocked application", at({ status: "BLOCKED" }), store, { outcome: "blocked" }],
        ["an order without the item on a blocked application", at({ status: "BLOCKED" }), noItem, { outcome: "no_item", status: "BLOCKED" }],
        ["an order before payment is due", at({ status: "PENDING_EXTERNAL_ACTION" }), store, { outcome: "nothing_due" }],
        ["an order without the item before payment is due", at({ status: "PENDING_EXTERNAL_ACTION" }), noItem, { outcome: "nothing_due" }],
        ["an order without the item", facts, noItem, { outcome: "no_item", status: "PENDING_PAYMENT" }],
        ["an order whose items weren't checked", facts, { ...store, hasMembershipItem: undefined }, { outcome: "settle" }],
        ["an order for an application awaiting payment", facts, store, { outcome: "settle" }],
        ["a certify, neither side having an order", facts, manual, { outcome: "settle" }],
        ["a certify, which needs no item", facts, { ...manual, hasMembershipItem: false }, { outcome: "settle" }],
    ])("lands %s", (_label, given, opts, landing) => {
        expect(paymentLanding(given, opts)).toEqual(landing);
    });
});

it("names a payment's kind by who recorded it", () => {
    expect(paymentKind({ via: "payment", grantedYear: 2099 })).toBe("STORE_ORDER");
    expect(paymentKind({ ...manual, grantedYear: 2099 })).toBe("BOARD_GRANT");
    expect(paymentKind(manual)).toBe("PLAN_CERTIFIED");
});

it("keeps a certify's note as typed, and none when blank or for a store order", () => {
    expect(certificationNoteOf({ ...manual, reason: " Board vote " })).toBe(" Board vote ");
    expect(certificationNoteOf({ ...manual, reason: "  " })).toBeUndefined();
    expect(certificationNoteOf({ via: "payment", reason: "Board vote" })).toBeUndefined();
});

it("activates only a signed application with a clear, undisputed check", () => {
    const ready = { bgClearedAt: today, contractSignedAt: today };
    expect(settledStep(ready, false)).toBe("ACTIVE");
    expect(settledStep(ready, true)).toBe("PENDING_BG_CLEARANCE");
    expect(settledStep({ ...ready, bgClearedAt: null }, false)).toBe("PENDING_BG_CLEARANCE");
    expect(settledStep({ ...ready, contractSignedAt: null }, true)).toBe("PENDING_EXTERNAL_ACTION");
});

describe("settledAudit", () => {
    const year = { paidYear: 2100, appliedForYear: 2099, yearMismatch: true };

    it("records a grant's year and reason over a dispute's", () => {
        expect(settledAudit("PENDING_BG_CLEARANCE", true, { ...manual, grantedYear: 2100, reason: "Board vote" }, year)).toEqual({
            status: "PENDING_BG_CLEARANCE", via: "manual", paid: true, bgCleared: false, certificationNote: "Board vote", grantedYear: 2100, reason: "Board vote", appliesToYear: 2100, membershipYear: 2099, acknowledgeYearMismatch: true,
        });
        expect(settledAudit("PENDING_BG_CLEARANCE", true, { ...manual, grantedYear: 2100 }, year)).toMatchObject({ reason: null });
        expect(settledAudit("PENDING_BG_CLEARANCE", true, manual, year)).toMatchObject({ reason: "a person in the household has a disputed background check" });
    });

    it("records a store order with no certify keys", () => {
        expect(Object.keys(settledAudit("ACTIVE", false, { via: "payment" }, year))).toEqual(["status", "via"]);
        expect(settledAudit("PENDING_EXTERNAL_ACTION", false, { via: "payment" }, year)).toEqual({ status: "PENDING_EXTERNAL_ACTION", via: "payment", paid: true, contractSigned: false });
    });

    it("records an approved payment-plan request as closed", () => {
        expect(settledAudit("ACTIVE", false, { ...manual, requireRequested: true }, { ...year, yearMismatch: false })).toEqual({
            status: "ACTIVE", via: "manual", paymentPlanApproved: true, isPaymentPlanRequested: false, appliesToYear: 2100, membershipYear: 2099,
        });
    });
});

it("charges a volunteer family its price only with a code that gets it", () => {
    const fees = { standardMembershipFeeCents: 10000, volunteerMembershipFeeCents: 4000, volunteerFamilyDiscountCode: " CODE " };
    expect(membershipPrice(true, fees)).toEqual({ amountCents: 4000, discountCode: "CODE", codeMissing: false });
    expect(membershipPrice(true, { ...fees, volunteerFamilyDiscountCode: " " })).toEqual({ amountCents: 4000, discountCode: null, codeMissing: true });
    expect(membershipPrice(true, { ...fees, volunteerMembershipFeeCents: 10000 })).toEqual({ amountCents: 10000, discountCode: null, codeMissing: false });
    expect(membershipPrice(true, { ...fees, standardMembershipFeeCents: 0, volunteerMembershipFeeCents: 0 })).toEqual({ amountCents: 0, discountCode: "CODE", codeMissing: false });
    expect(membershipPrice(false, fees)).toEqual({ amountCents: 10000, discountCode: null, codeMissing: false });
    expect(membershipPrice(true, null)).toEqual({ amountCents: 0, discountCode: null, codeMissing: false });
});
