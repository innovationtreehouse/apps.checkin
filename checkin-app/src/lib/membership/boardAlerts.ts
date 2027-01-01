import { randomUUID } from "crypto";
import { orgToday } from "@/lib/appSettings";
import type { DbClient } from "@/lib/db-client";
import { enqueueToList, enqueueToPerson } from "@/lib/emailOutbox";
import { config } from "@/lib/config";
import { leadMembersWhere } from "@/lib/household/leads";
import type { RejectionState } from "@/lib/membership/rules/checkReview";
import { isYouth } from "@/lib/time";

/**
 * Board-facing membership email alerts. Each writes its email to the outbox through `db`, so in
 * the decision's transaction it commits or rolls back with the decision, and returns the outbox
 * ids for `deliverOutbox` to send after commit. Kept dependency-light (the outbox and a few reads)
 * so both the review path (review.ts) and the payment path (payment.ts) can call them without an
 * import cycle.
 */

/**
 * Email the Board list that a household which ALREADY PAID did not pass
 * background-check review, so a refund can be arranged out-of-band. Written in
 * BOTH orderings — a reject after the payment landed (settleHouseholdBg.ts) and a
 * payment webhook that lands after the reject (payment.ts). (We never move money
 * automatically.)
 */
export async function notifyBoardPaidReject(db: DbClient, processId: number): Promise<number[]> {
    return [await enqueueToList(db, "board", "board.paidReject", {
        processId: String(processId),
        actionLink: `${config.baseUrl()}/membership-ops/applications`,
    })];
}

/**
 * Email the Board list that a household's background-check settle failed after its event and the
 * application is now stuck, waiting on a Retry from System Status. Ids only.
 */
export async function notifyBoardSettleStuck(db: DbClient, processId: number): Promise<number[]> {
    return [await enqueueToList(db, "board", "board.bgSettleStuck", {
        processId: String(processId),
        actionLink: `${config.baseUrl()}/system-status/health`,
    })];
}

const REJECTED_TEMPLATE = {
    waiting: "board.checkRejected",
    split: "board.checkSplit",
    decided: "board.checkRejectedTwice",
} as const satisfies Record<RejectionState, string>;

/**
 * Email the Board list what a decision made of a check review that carries a rejection
 * (`state`): it waits for a second reviewer, its reviewers disagree, or two rejected it.
 * A paid application blocked by the rejection gets `notifyBoardPaidReject` instead.
 *
 * The list is one address, so nobody can be left off it. When a Board member lives in the
 * person's household, or the one that asked for the check, the email goes to each Board
 * member outside them instead.
 */
export async function notifyBoardCheckRejected(db: DbClient, reviewId: number, state: RejectionState): Promise<number[]> {
    const review = await db.orgMembershipProcess.findUnique({
        where: { id: reviewId },
        select: { requestedForHouseholdId: true, subjectPerson: { select: { name: true, householdId: true, household: { select: { name: true } } } } },
    });
    const person = review?.subjectPerson;
    if (!person) return [];
    const ctx = {
        personName: person.name,
        householdName: person.household.name,
        reviewId: String(reviewId),
        actionLink: `${config.baseUrl()}/membership-ops/applications`,
    };
    const key = REJECTED_TEMPLATE[state];
    const board = await db.person.findMany({ where: { isBoardMember: true }, select: { id: true, householdId: true }, orderBy: { id: "asc" } });
    const outside = board.filter((b) => b.householdId !== person.householdId && b.householdId !== review.requestedForHouseholdId);
    if (outside.length === board.length) return [await enqueueToList(db, "board", key, ctx)];
    const ids: number[] = [];
    for (const { id } of outside) {
        ids.push(await enqueueToPerson(db, { personId: id, key, ctx: () => ctx, change: `background-check review #${reviewId}`, idempotencyKey: `check-review:${reviewId}:${id}:${randomUUID()}` }));
    }
    return ids;
}

/**
 * Email the Board list about each household lead a save has just shown to be under 18.
 * `before` is each saved person's date of birth before the save; only a lead who was
 * not a youth then is named, so re-saving the same date sends nothing. Call in the save's
 * transaction, after its writes.
 */
export async function notifyBoardOfYouthLeads(db: DbClient, before: { id: number; dateOfBirth: Date | null }[]): Promise<number[]> {
    const today = await orgToday();
    const newlyYouth = before.filter((p) => !isYouth(p.dateOfBirth, today)).map((p) => p.id);
    if (newlyYouth.length === 0) return [];
    const leads = await db.person.findMany({
        where: { id: { in: newlyYouth }, ...leadMembersWhere() },
        select: { name: true, dateOfBirth: true, household: { select: { id: true, name: true } } },
    });
    const ids: number[] = [];
    for (const lead of leads.filter((p) => isYouth(p.dateOfBirth, today))) {
        ids.push(await enqueueToList(db, "board", "board.youthHouseholdLead", {
            personName: lead.name,
            householdName: lead.household.name,
            actionLink: `${config.baseUrl()}/membership-ops/households/${lead.household.id}`,
        }));
    }
    return ids;
}

/** One-line human description per payment-exception kind, for the board email. */
const EXCEPTION_BLURB: Record<string, string> = {
    PAID_WHILE_BLOCKED: "a household paid but its application is blocked at background check — a refund may be needed",
    NO_ITEM: "a paid order did not contain the membership/program product",
    UNMATCHED_ORDER: "a paid order could not be attributed to an application awaiting payment (no or ambiguous match, or a payment after the application was closed), or a paid program order can't be shown to come from the named children's own household — nobody was activated",
    REFUND: "a membership/enrollment's order was refunded (an application still waiting on its check is held, not activated)",
    CHARGEBACK: "a chargeback/dispute was filed against an active membership/enrollment's payment",
    CANCELLED: "an active membership/enrollment's order was cancelled",
    REVERSED_BEFORE_ACTIVATION: "a payment was refunded/cancelled before the family was activated",
    AMOUNT_MISMATCH: "a paid order does not pay for what the app holds against it: its membership item was dropped, or it pays for fewer program seats than the people holding or waiting on them",
    DISCOUNT_UNAUTHORIZED: "an order used a discount its household isn't entitled to (the volunteer code on a non-volunteer membership, or a program member code from another household or an unsettled one)",
    ACTIVE_WITHOUT_PAYMENT: "a membership/enrollment is active with no matching payment on file",
    DENIED_HOUSEHOLD_ACTIVITY: "a household the board denied needs the board: something reached it after the denial (a payment, an approval or an application) and its status was not changed, or, where a program is named, one of its members is enrolled in, volunteers on or leads that program — remove that by hand once the program's leaders know",
    PAYMENT_UNVERIFIABLE: "an active membership/enrollment records a Shopify order that isn't in the mirror — its payment can't be verified",
    DUPLICATE_PAYMENT: "a paid program order bought a seat for someone already enrolled (paid, comped or approved) — a refund may be needed",
    UNCLAIMED_SEATS: "a paid program order bought seats no pending enrollment uses (withdrawn, expired, extra or never claimed) — money taken, seat unused",
    MIXED_HOUSEHOLDS: "a paid program order names children from more than one household — nobody was activated",
    DUPLICATE_MEMBERSHIP_PAYMENT: "a household paid for a membership year that was already settled (paid in the store, plan certified or year granted) — a refund may be needed",
    CHECK_FAILED: "the daily payment check could not process a Shopify order and moved past it — check that order by hand",
    CHECK_STOPPED: "the daily payment check stopped after repeated order failures — missed payments are not being recovered until the check is fixed",
};

const paymentExceptionCtx = (kind: string, exceptionId: number) => ({
    kind,
    blurb: EXCEPTION_BLURB[kind] ?? "a payment problem was detected",
    exceptionId: String(exceptionId),
    actionLink: `${config.baseUrl()}/finance-ops/payments`,
});

/**
 * Escalate a payment reconciliation problem to the board, written through `db` in the
 * transaction that records the problem; returns the outbox ids. CRITICAL (a chargeback,
 * a refund that stops an activation, or a stopped daily check) emails; WARN-level problems
 * are surfaced on the finance-ops payments dashboard + the red-dot count only, so a routine
 * refund doesn't put mail in five inboxes. The reconciler that raises these runs once daily,
 * so the dashboard is itself effectively a daily digest.
 */
export async function enqueueBoardPaymentException(
    db: DbClient,
    kind: string,
    severity: "WARN" | "CRITICAL",
    exceptionId: number,
): Promise<number[]> {
    if (severity !== "CRITICAL") return [];
    return [await enqueueToList(db, "board", "board.paymentException", paymentExceptionCtx(kind, exceptionId))];
}
