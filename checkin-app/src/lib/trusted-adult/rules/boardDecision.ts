export interface DecideInput {
    decision: "APPROVE" | "DENY" | "REQUEST_INFO";
    /** Required on APPROVE: the outward note keyholders & program leads will see. */
    sharedNote?: string | null;
    /** Board-private reasoning (never shown outside the board). */
    note?: string | null;
    /**
     * DENY only. When true, also REVOKE every live (APPROVED) review — "Deny &
     * Revoke": reject the adult entirely, not just the proposed change. When false
     * (plain "Deny"), a live prior approval is left intact and keeps authorizing the
     * adult at the front desk; only the reviewed submission is denied.
     */
    revokePriorApprovals?: boolean;
}

/** Why a decision can't be judged at all, whatever the review holds; null when it can. */
export function decisionInputRefusal(input: DecideInput): { code: "bad_input"; message: string } | null {
    if (input.decision === "APPROVE" && !input.sharedNote?.trim()) {
        return {
            code: "bad_input",
            message: "A shared note (what keyholders & program leads should know, e.g. who can pick up whom) is required to approve.",
        };
    }
    if (!["APPROVE", "DENY", "REQUEST_INFO"].includes(input.decision)) return { code: "bad_input", message: "Unknown decision." };
    return null;
}

const APPROVAL_VALID_DAYS = 365;

function daysFromNow(base: Date, days: number): Date {
    const d = new Date(base);
    d.setUTCDate(d.getUTCDate() + days);
    return d;
}

/**
 * When an approval of a review ends. `previousEnd` is the latest end among the adult's earlier
 * approvals; `earliest` is the earliest end still in force when the family submitted.
 *   - No earlier end, or one already past at submission: a year from the submission.
 *   - A change (MODIFIED) submitted while the earlier approval is in force: that end.
 *   - Otherwise a year from the earlier end.
 */
export function approvalEndOf({ kind, createdAt, previousEnd, earliest }: { kind: string; createdAt: Date; previousEnd: Date | null; earliest: Date }): Date {
    if (!previousEnd || previousEnd < earliest) return daysFromNow(createdAt, APPROVAL_VALID_DAYS);
    return kind === "MODIFIED" ? previousEnd : daysFromNow(previousEnd, APPROVAL_VALID_DAYS);
}

/** What only an approval is judged on. `earliest` is the earliest end still in force now, not at submission. */
export type ApprovalFacts = { householdDenied: boolean; end: Date; earliest: Date };

type Deciding = { note?: string | null } & (
    | { decision: "APPROVE"; sharedNote: string; approval: ApprovalFacts }
    | { decision: "DENY" | "REQUEST_INFO" }
);

type ApprovalColumns = { effectiveFrom: Date; reviewBy: Date; sharedNote: string };

type DecisionOutcome =
    | { ok: false; code: "wrong_phase"; message: string }
    | {
        ok: true;
        status: "APPROVED" | "DENIED" | "PENDING_SUBJECT_ACTION";
        columns: { decision: DecideInput["decision"]; decisionNote: string | null } & Partial<ApprovalColumns>;
    };

/** Where a Board decision takes a review in `reviewStatus`, and the columns it writes, or why it is refused. */
export function decisionOutcome(reviewStatus: string, deciding: Deciding, now: Date): DecisionOutcome {
    const refuse = (message: string) => ({ ok: false as const, code: "wrong_phase" as const, message });
    if (reviewStatus !== "PENDING_BOARD_REVIEW") return refuse("This review is not awaiting board review.");

    const decided = { decision: deciding.decision, decisionNote: deciding.note?.trim() || null };
    if (deciding.decision !== "APPROVE") {
        return { ok: true, status: deciding.decision === "DENY" ? "DENIED" : "PENDING_SUBJECT_ACTION", columns: decided };
    }
    const { householdDenied, end, earliest } = deciding.approval;
    if (householdDenied) return refuse("This household has been denied membership, so its trusted-adult review cannot be approved.");
    if (end < earliest) return refuse("This approval would already have lapsed — deny it and the family renews.");
    return { ok: true, status: "APPROVED", columns: { ...decided, effectiveFrom: now, reviewBy: end, sharedNote: deciding.sharedNote.trim() } };
}

type DenialNotice =
    | { template: "trustedAdult.deniedRevoked" | "trustedAdult.notApproved" }
    | { template: "trustedAdult.changeNotApproved"; until: string };

/**
 * The email a denial sends, worded by what survives it. `live` is the approval still in force
 * after the denial, with the last day it holds, or null when there is none.
 */
export function denialNotice({ priorRevoked, live }: { priorRevoked: boolean; live: { lastDay: string | null } | null }): DenialNotice {
    if (priorRevoked) return { template: "trustedAdult.deniedRevoked" };
    if (!live) return { template: "trustedAdult.notApproved" };
    return { template: "trustedAdult.changeNotApproved", until: live.lastDay ? ` (valid until ${live.lastDay})` : "" };
}
