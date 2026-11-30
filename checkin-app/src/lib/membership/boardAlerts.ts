import prisma from "@/lib/prisma";
import { orgToday } from "@/lib/appSettings";
import { emailBoardMembers } from "@/lib/emailRecipients";
import { config } from "@/lib/config";
import { logger } from "@/lib/logger";
import { leadMembersWhere } from "@/lib/household/leads";
import { isYouth } from "@/lib/time";

/**
 * Board-facing membership email alerts. Kept dependency-light (prisma plus the
 * emailRecipients helper) so both the review path
 * (review.ts) and the payment path (payment.ts) can fire them without an import
 * cycle.
 */

/**
 * Email board members that a household which ALREADY PAID did not pass
 * background-check review, so a refund can be arranged out-of-band. Fires in
 * BOTH orderings — a reject after the payment landed (review.ts) and a payment
 * webhook that lands after the reject (payment.ts). (We never move money
 * automatically.)
 */
export async function notifyBoardPaidReject(processId: number): Promise<void> {
    await emailBoardMembers("board.paidReject", {
        processId: String(processId),
        actionLink: `${config.baseUrl()}/membership-ops/applications`,
    }, "Paid-reject board ping failed:");
}

/**
 * Email board members that a household's background-check settle failed after its event and the
 * application is now stuck, waiting on a Retry from System Status. Ids only. Never throws.
 */
export async function notifyBoardSettleStuck(processId: number): Promise<void> {
    await emailBoardMembers("board.bgSettleStuck", {
        processId: String(processId),
        actionLink: `${config.baseUrl()}/system-status/health`,
    }, "Stuck-settle board ping failed:");
}

/**
 * Email board members that a check review was rejected where no paid application
 * was blocked: an ACTIVE household, one with no open application, or one
 * whose open application is unpaid. Nothing changes on the membership; the Board decides.
 * Never throws: it runs after the decision has committed.
 * A paid application blocked by the rejection gets `notifyBoardPaidReject` instead.
 */
export async function notifyBoardCheckRejected(reviewId: number): Promise<void> {
    const review = await prisma.orgMembershipProcess.findUnique({
        where: { id: reviewId },
        select: { subjectPerson: { select: { name: true, household: { select: { name: true } } } } },
    }).catch((error: unknown) => {
        logger.error("Check-rejected board ping failed:", { reviewId }, error);
        return null;
    });
    const person = review?.subjectPerson;
    if (!person) return;
    await emailBoardMembers("board.checkRejected", {
        personName: person.name,
        householdName: person.household.name,
        reviewId: String(reviewId),
        actionLink: `${config.baseUrl()}/membership-ops/applications`,
    }, "Check-rejected board ping failed:");
}

/**
 * Email board members about each household lead a save has just shown to be under 18.
 * `before` is each saved person's date of birth before the save; only a lead who was
 * not a youth then is named, so re-saving the same date sends nothing. Call after the
 * save commits. Never throws.
 */
export async function notifyBoardOfYouthLeads(before: { id: number; dateOfBirth: Date | null }[]): Promise<void> {
    const today = await orgToday();
    const newlyYouth = before.filter((p) => !isYouth(p.dateOfBirth, today)).map((p) => p.id);
    if (newlyYouth.length === 0) return;
    let leads;
    try {
        leads = await prisma.person.findMany({
            where: { id: { in: newlyYouth }, ...leadMembersWhere() },
            select: { name: true, dateOfBirth: true, household: { select: { id: true, name: true } } },
        });
    } catch (error) {
        logger.error("Youth-lead board ping failed:", { ids: newlyYouth }, error);
        return;
    }
    for (const lead of leads.filter((p) => isYouth(p.dateOfBirth, today))) {
        await emailBoardMembers("board.youthHouseholdLead", {
            personName: lead.name,
            householdName: lead.household.name,
            actionLink: `${config.baseUrl()}/membership-ops/households/${lead.household.id}`,
        }, "Youth-lead board ping failed:");
    }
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
    AMOUNT_MISMATCH: "a payment does not cover the expected membership fee/price",
    DISCOUNT_UNAUTHORIZED: "an order used a discount its household isn't entitled to (the volunteer code on a non-volunteer membership, or a program member code from another household or an unsettled one)",
    ACTIVE_WITHOUT_PAYMENT: "a membership/enrollment is active with no matching payment on file",
    DENIED_HOUSEHOLD_ACTIVITY: "a household the board denied needs the board: something reached it after the denial (a payment, an approval or an application) and its status was not changed, or, where a program is named, one of its members is enrolled in, volunteers on or leads that program — remove that by hand once the program's leaders know",
    PAYMENT_UNVERIFIABLE: "an active membership/enrollment records a Shopify order that isn't in the mirror — its payment can't be verified",
    DUPLICATE_PAYMENT: "a paid program order bought a seat for someone already enrolled (paid, comped or approved) — a refund may be needed",
    UNCLAIMED_SEATS: "a paid program order bought seats no pending enrollment uses (withdrawn, expired or extra) — money taken, seat unused",
    MIXED_HOUSEHOLDS: "a paid program order names children from more than one household — nobody was activated",
    DUPLICATE_MEMBERSHIP_PAYMENT: "a household paid for a membership year that was already settled (paid in the store, plan certified or year granted) — a refund may be needed",
    CHECK_FAILED: "the daily payment check could not process a Shopify order and moved past it — check that order by hand",
    CHECK_STOPPED: "the daily payment check stopped after repeated order failures — missed payments are not being recovered until the check is fixed",
};

/**
 * Escalate a payment reconciliation problem to the board. CRITICAL (a chargeback,
 * a refund that stops an activation, or a stopped daily check) emails immediately; WARN-level problems are surfaced on the finance-ops payments
 * dashboard + the red-dot count only, so a routine refund doesn't put mail in five
 * inboxes. The reconciler that raises these runs once daily, so the dashboard is
 * itself effectively a daily digest — a separate WARN digest email would just be
 * the same list, pushed. Never throws — email failures are swallowed.
 */
export async function notifyBoardPaymentException(
    kind: string,
    severity: "WARN" | "CRITICAL",
    exceptionId: number,
): Promise<void> {
    if (severity !== "CRITICAL") return; // WARN → dashboard + red-dot only.
    await emailBoardMembers("board.paymentException", {
        kind,
        blurb: EXCEPTION_BLURB[kind] ?? "a payment problem was detected",
        exceptionId: String(exceptionId),
        actionLink: `${config.baseUrl()}/finance-ops/payments`,
    }, "Payment-exception board ping failed:");
}
