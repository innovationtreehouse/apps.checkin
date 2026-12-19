/**
 * The drift report's classes beyond the machines' own invariants: what each finding is
 * called, how it counts, and what the Board does about it.
 */

/**
 * How a finding counts:
 * - invariant: a machine's own `validate` refuses the row;
 * - gate: a disagreement the next status release waits on;
 * - accepted: a decided quirk, listed and never counted;
 * - known: a gap a later release closes, listed and never counted;
 * - info: shown for reading only.
 */
export type DriftTier = "invariant" | "gate" | "accepted" | "known" | "info";

export type DriftClass = {
    tier: DriftTier;
    /** A plain-words name for the finding. */
    title: string;
    /** What the Board does about it, shown on Problems for the tiers listed there. */
    action: string;
};

const MISSED_WRITE = "A write left this column out of step with the application. Nothing for the Board to change: report it to the developers as a missed write.";
const LISTED_ONLY = "Listed for reading; nothing to do.";
const HEAL_FAILED = "Nothing for the Board to change: report it to the developers. The next nightly run tries again.";

/** The application-track classes. */
export const TRACK_DRIFT_CLASSES = {
    "track-submitted-at": { tier: "gate", title: "Submitted time disagrees with the application's step", action: MISSED_WRITE },
    "track-refund-owed-at": { tier: "gate", title: "Refund-owed time disagrees with the denial and payment", action: MISSED_WRITE },
    "track-check-gate": { tier: "gate", title: "Stored household check disagrees with the people's checks", action: MISSED_WRITE },
    "track-blocked-at": { tier: "gate", title: "Blocked time disagrees with the application's block", action: MISSED_WRITE },
    "track-archived-at": { tier: "gate", title: "Closed time disagrees with whether the application is closed", action: MISSED_WRITE },
    "track-archived-reason": { tier: "gate", title: "Close reason disagrees with whether the application is closed", action: MISSED_WRITE },
    "track-activated-at": { tier: "gate", title: "Activation time disagrees with whether the application is active", action: MISSED_WRITE },
    "track-payment-reversed-at": { tier: "gate", title: "Reversed-payment time disagrees with the reversal ledger", action: MISSED_WRITE },
    "track-heal-failed": { tier: "gate", title: "The nightly heal of this application's track columns failed", action: HEAL_FAILED },
    "status-disagrees": {
        tier: "gate",
        title: "The step its facts give differs from its stored step",
        action: "Open the application and compare its step with its agreement, payment and household check. Report it to the developers if they do not match.",
    },
    "legacy-status": {
        tier: "gate",
        title: "Application at a step the app no longer uses",
        action: "Open the application and move it to a current step, or close it.",
    },
    "agreement-signed-without-time": {
        tier: "gate",
        title: "Agreement marked signed with no signing time",
        action: "Decide whether this agreement was signed. Record the signature if it was; close it and send a new one if it was not.",
    },
    "reversal-not-in-ledger": {
        tier: "gate",
        title: "Paid on an order the store reversed, with the reversal not recorded",
        action: "Open the order's payment problem and resolve it, so the reversal is recorded against the application.",
    },
    "owner-rule": {
        tier: "gate",
        title: "Row names the wrong owner for its kind",
        action: "Nothing for the Board to change: report it to the developers.",
    },
    "accepted-blocked-before-submit": {
        tier: "accepted",
        title: "Not yet submitted, in a household whose check is blocked",
        action: "Accepted: the application blocks when the family submits or the household's next review settles.",
    },
    "accepted-check-fell-back": {
        tier: "accepted",
        title: "Waiting for payment while the household's check is no longer started",
        action: "Accepted: the stored step stays until the next status release, which sends it back to the agreement step.",
    },
    "known-manual-payment-on-reversed-order": {
        tier: "known",
        title: "Manual payment marked reversed by an earlier refunded order",
        action: "Known: the next status release follows the paying row instead of the earlier order.",
    },
    "info-activated-then-closed": { tier: "info", title: "Closed after it was active, activation time kept", action: LISTED_ONLY },
    "info-settle-in-flight": {
        tier: "info",
        title: "Skipped: its household changed in the last few minutes, or its settle is stuck",
        action: "Compared on the next run.",
    },
} satisfies Record<string, DriftClass>;

export type TrackDriftClass = keyof typeof TRACK_DRIFT_CLASSES;

/** The signing-request classes: each request against the agreement or application row it was copied from. */
export const SIGNING_DRIFT_CLASSES = {
    "signing-request-disagrees": { tier: "gate", title: "Signing record disagrees with its agreement or application", action: MISSED_WRITE },
    "signing-request-ownerless": {
        tier: "gate",
        title: "Personal agreement's signing record names nobody",
        action: "Open the agreement, find whose it is, and send that person's name to the developers.",
    },
    "signing-close-defaulted-board": {
        tier: "gate",
        title: "Closed agreement filed as closed by the Board, with no record that the Board closed it",
        action: "Find why this agreement closed (a role removed, a newer signature, a merge, the person becoming a lead, the year ending, or the Board) and send the reason to the developers.",
    },
    "signing-heal-failed": { tier: "gate", title: "The nightly heal of this agreement's or application's signing record failed", action: HEAL_FAILED },
    "known-request-held-for-resign": {
        tier: "known",
        title: "Closed application's signing request kept open as the household's re-sign",
        action: "Known: it closes once the household signs or no longer owes a re-sign.",
    },
} satisfies Record<string, DriftClass>;

export type SigningDriftClass = keyof typeof SIGNING_DRIFT_CLASSES;

/** The payment and plan-request classes: each application's money columns and plan flags against its rows, and rows the backfill could not fill in. */
export const PAYMENT_DRIFT_CLASSES = {
    "payment-paid-at": { tier: "gate", title: "Paid time disagrees with the payment records", action: MISSED_WRITE },
    "payment-refund-owed-at": { tier: "gate", title: "Refund-owed time disagrees with the paying record", action: MISSED_WRITE },
    "payment-plan-request": { tier: "gate", title: "Payment-plan request disagrees with the application's request", action: MISSED_WRITE },
    "payment-order-on-two-rows": {
        tier: "gate",
        title: "Store order recorded on more than one payment record",
        action: "Open the order in the store, find which application it paid, and send that application to the developers.",
    },
    "payment-two-paying-rows": {
        tier: "gate",
        title: "Application with more than one unrefunded payment counted as paying it",
        action: "Find which of these payments paid the application, in the store or the Board's records, and send that payment to the developers. Do not record a refund on the application: it refunds every payment listed. A closed application needs this too.",
    },
    "payment-refund-unknown": {
        tier: "gate",
        title: "Refunded payment with no refund time",
        action: "Find when this order was refunded, in the store or the Board's records, and send the date to the developers.",
    },
    "payment-missing-year-or-time": {
        tier: "gate",
        title: "Payment record with no membership year or no recorded time",
        action: "Find which membership year this payment bought and when it was made, and send both to the developers.",
    },
    "payment-approval-unlinked": {
        tier: "gate",
        title: "Approved payment plan with no payment recorded against it",
        action: "Open the application and check whether the approved plan was recorded as its payment. Send what you find to the developers.",
    },
    "payment-grant-as-certified": {
        tier: "gate",
        title: "Manual payment filed as a certified payment, with no record of how it was made",
        action: "Find whether this payment was a Board grant or a certified payment, and send the answer to the developers.",
    },
    "payment-heal-failed": { tier: "gate", title: "The nightly heal of this application's payment records failed", action: HEAL_FAILED },
    "info-duplicate-resolved-unrefunded": { tier: "info", title: "Duplicate payment resolved with no refund recorded", action: LISTED_ONLY },
} satisfies Record<string, DriftClass>;

export type PaymentDriftClass = keyof typeof PAYMENT_DRIFT_CLASSES;

/** Every class beyond the machines' own invariants, by name. */
export const DRIFT_CLASSES = { ...TRACK_DRIFT_CLASSES, ...SIGNING_DRIFT_CLASSES, ...PAYMENT_DRIFT_CLASSES };

const BY_NAME = new Map<string, DriftClass>(Object.entries(DRIFT_CLASSES));

/** The class of a recorded finding, or null for a machine's own invariant. */
export function driftClass(invariant: string): DriftClass | null {
    return BY_NAME.get(invariant) ?? null;
}

/** The tiers the Problems list and its nightly email carry. */
export function onProblems(tier: DriftTier): boolean {
    return tier === "invariant" || tier === "gate";
}
