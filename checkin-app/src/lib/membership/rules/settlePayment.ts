import type { MembershipPaymentKind } from "@/generated/prisma/client";
import { HOUSEHOLD_CHANGED } from "@/lib/membership/grantRefusals";
import type { HouseholdStatus } from "@/lib/membership/householdStatus";
import { endedPaymentPlanYearRefusal, membershipYearLabel } from "@/lib/programYear";

/**
 * `boundary` goes with `requireRequested`: the request's own year is then read
 * under the row lock and certified in place of `appliesToYear`. It also goes with
 * `acknowledgeYearMismatch`: a Board-named year that differs from the application's
 * own year is refused unless that is true. A payment-plan approval is never refused
 * for a mismatch. `expectedHouseholdStatus` refuses a manual certify once the
 * household, read under the row lock, has left that status.
 */
export type SettleOpts = { via: "payment" | "manual"; actorId?: number; shopifyOrderId?: string; hasMembershipItem?: boolean; reason?: string; appliesToYear?: number | null; grantedYear?: number; requireRequested?: boolean; acknowledgeYearMismatch?: boolean; boundary?: Date | null; expectedHouseholdStatus?: HouseholdStatus };

/** The refusal for a Board-named year that differs from the application's own, unacknowledged. */
export function yearMismatchRefusal(appliedFor: number, paidFor: number): string {
    return `This application is for ${membershipYearLabel(appliedFor)}. You are recording a payment for ${membershipYearLabel(paidFor)}. Confirm the year doesn't match the application to continue.`;
}

/** The application a payment settles, as read under its row lock. */
type Settling = { status: string; paidAt: Date | null; isPaymentPlanRequested: boolean; paymentPlanYear: number | null };

/** The year a payment buys, and whether the Board knowingly named one other than the application's own. */
export type PaidYear = { paidYear: number; appliedForYear: number; yearMismatch: boolean };

/**
 * The year a payment buys: the one it names, else the application's own. A Board
 * certify is refused here unless the application awaits payment, its request (when it
 * decides one) is still open with a year that hasn't ended, and the household is one
 * the Board may certify.
 */
export function paidYearOf(
    process: Settling, appliedForYear: number, household: HouseholdStatus, opts: SettleOpts, today: Date,
): ({ ok: true } & PaidYear) | { ok: false; message: string } {
    const refuse = (message: string) => ({ ok: false as const, message });
    let paidYear = opts.appliesToYear ?? appliedForYear;
    if (opts.via !== "manual") return { ok: true, paidYear, appliedForYear, yearMismatch: false };

    if (opts.requireRequested) {
        if (!process.isPaymentPlanRequested || process.status !== "PENDING_PAYMENT") return refuse("No pending payment-plan request");
        if (process.paymentPlanYear === null) return refuse("This request has no membership year. Deny it; the family can ask again.");
        const ended = endedPaymentPlanYearRefusal(process.paymentPlanYear, opts.boundary, today);
        if (ended) return refuse(ended);
        paidYear = process.paymentPlanYear;
    } else if (paidYear !== appliedForYear && !opts.acknowledgeYearMismatch) {
        return refuse(yearMismatchRefusal(appliedForYear, paidYear));
    }
    if (process.paidAt) return refuse("This application is already paid.");
    if (process.status !== "PENDING_PAYMENT") return refuse("This application is not awaiting payment.");
    if (household === "DENIED") return refuse("This household is denied. Restore it before recording a payment.");
    if (opts.expectedHouseholdStatus && household !== opts.expectedHouseholdStatus) return refuse(HOUSEHOLD_CHANGED);
    return { ok: true, paidYear, appliedForYear, yearMismatch: !opts.requireRequested && paidYear !== appliedForYear };
}

/** What decides where a payment lands, as read under the locks. `recorded` and `reversed` are about the payment's own order. */
export type LandingFacts = {
    process: { id: number; status: string; paidAt: Date | null; shopifyOrderId: string | null };
    open: boolean;
    household: HouseholdStatus;
    recorded: { processId: number; paying: boolean; refundOwedAt: Date | null } | null;
    reversed: boolean;
};

/** Where a payment lands. `recordOwed`: the order still needs a row saying it is owed back. */
export type PaymentLanding =
    | { outcome: "noop" | "refunded" | "nothing_due" | "blocked" | "settle" }
    | { outcome: "denied"; recordOwed: boolean }
    | { outcome: "no_item"; status: "BLOCKED" | "PENDING_PAYMENT" };

/** Where a payment lands, the first match winning. Only `settle` and `blocked` record it as paid. */
export function paymentLanding({ process, open, household, recorded, reversed }: LandingFacts, opts: SettleOpts): PaymentLanding {
    const denied = household === "DENIED";
    // Only an order can repeat or be reversed: a certify has none, and must not match an application with none.
    if (opts.shopifyOrderId) {
        if (process.shopifyOrderId === opts.shopifyOrderId) return { outcome: "noop" };
        if (recorded) {
            // Money a denied household is owed back goes to the Board again on a retried notice.
            const owedHere = recorded.processId === process.id && !recorded.paying && recorded.refundOwedAt !== null;
            return owedHere && denied ? { outcome: "denied", recordOwed: false } : { outcome: "noop" };
        }
        if (reversed) return { outcome: "refunded" };
    }
    // DENIED before "already paid": any money reaching a denied household goes to the Board as DENIED activity.
    if (denied) return { outcome: "denied", recordOwed: !!opts.shopifyOrderId && open };
    if (process.paidAt || process.status === "ACTIVE") return { outcome: "nothing_due" };
    // A checkout link exists only at PENDING_PAYMENT; money for any other step was not due.
    if (process.status !== "BLOCKED" && process.status !== "PENDING_PAYMENT") return { outcome: "nothing_due" };
    // The order must contain the membership product, matched by variant id, not by total. BLOCKED
    // too: a Board reset of a paid BLOCKED row leads to clearance, which would then activate it.
    if (opts.via === "payment" && opts.hasMembershipItem === false) return { outcome: "no_item", status: process.status };
    return { outcome: process.status === "BLOCKED" ? "blocked" : "settle" };
}

export function paymentKind({ via, grantedYear }: SettleOpts): MembershipPaymentKind {
    if (via === "payment") return "STORE_ORDER";
    return grantedYear !== undefined ? "BOARD_GRANT" : "PLAN_CERTIFIED";
}

/** The Board's note on a certify; undefined when blank, or for a store order. */
export const certificationNoteOf = ({ via, reason }: SettleOpts): string | undefined =>
    via === "manual" && reason?.trim() ? reason : undefined;

type SettledStep = "ACTIVE" | "PENDING_EXTERNAL_ACTION" | "PENDING_BG_CLEARANCE";

/**
 * Where a payment takes an application that awaits it. It activates only once its
 * agreement is signed and its check cleared with nobody disputed; else it is held at
 * the step still missing, the agreement first.
 */
export function settledStep(process: { bgClearedAt: Date | null; contractSignedAt: Date | null }, disputed: boolean): SettledStep {
    if (!process.contractSignedAt) return "PENDING_EXTERNAL_ACTION";
    return process.bgClearedAt && !disputed ? "ACTIVE" : "PENDING_BG_CLEARANCE";
}

/** What the audit row records of a settled payment. A grant's `reason` comes last, so it wins over a dispute's. */
export function settledAudit(status: SettledStep, disputed: boolean, opts: SettleOpts, year: PaidYear) {
    const certificationNote = certificationNoteOf(opts);
    const manual = opts.via === "manual";
    return {
        status,
        via: opts.via,
        ...(status !== "ACTIVE" ? { paid: true } : {}),
        ...(status === "PENDING_EXTERNAL_ACTION" ? { contractSigned: false } : {}),
        ...(disputed ? { bgCleared: false, reason: "a person in the household has a disputed background check" } : {}),
        ...(certificationNote ? { certificationNote } : {}),
        ...(manual && opts.requireRequested === true ? { paymentPlanApproved: true, isPaymentPlanRequested: false } : {}),
        ...(manual && opts.grantedYear !== undefined ? { grantedYear: opts.grantedYear, reason: opts.reason ?? null } : {}),
        ...(manual ? { appliesToYear: year.paidYear, membershipYear: year.appliedForYear, ...(year.yearMismatch ? { acknowledgeYearMismatch: true } : {}) } : {}),
    };
}

type FeeSettings = { standardMembershipFeeCents: number | null; volunteerMembershipFeeCents: number | null; volunteerFamilyDiscountCode: string | null };

/**
 * What a household's checkout charges, with the discount code that gets a volunteer
 * family its price. No code is used when both fees are equal, since it would undercut
 * the fee shown; `codeMissing` when the price needs one that isn't set.
 */
export function membershipPrice(isVolunteerFamily: boolean, settings: FeeSettings | null): { amountCents: number; discountCode: string | null; codeMissing: boolean } {
    const standardCents = settings?.standardMembershipFeeCents ?? 0;
    if (!isVolunteerFamily) return { amountCents: standardCents, discountCode: null, codeMissing: false };
    const amountCents = settings?.volunteerMembershipFeeCents ?? 0;
    // Two unset fees say nothing about the price, so the code still goes on.
    const discounted = amountCents !== standardCents || amountCents === 0;
    const discountCode = discounted ? settings?.volunteerFamilyDiscountCode?.trim() || null : null;
    return { amountCents, discountCode, codeMissing: !discountCode && amountCents !== standardCents };
}
