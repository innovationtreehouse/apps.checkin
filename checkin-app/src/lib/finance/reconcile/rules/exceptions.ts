export type Severity = "WARN" | "CRITICAL";

/** What a raiser says about a problem, beyond which row it is. */
export interface RaiseDetails {
    /** What the raiser sees on the order now; a resolved row reopens when it differs from what was stored. */
    evidence?: string;
    /** A person asked for this row to be tracked: reopen it even with no new evidence. */
    reopen?: boolean;
    /** Why the problem was raised, for the Board. Stored as given; it never decides a reopen. */
    reason?: string;
}

type StoredException = { status: string; severity: string; evidence: string | null; reason: string | null };

export type RaiseDecision =
    | { action: "create" }
    | { action: "leave" }
    | { action: "adoptEvidence"; evidence: string | null }
    | { action: "reopen"; evidence: string | null; reason: string | null }
    | { action: "update"; evidence: string | null; reason: string | null; escalated: boolean };

/**
 * What raising a problem does to the row already stored for it. A resolved row on an
 * order reopens only on new evidence or when a person asks; one with no order always
 * reopens. An open row never drops in severity. Evidence or a reason the raiser
 * leaves out keeps the stored one.
 */
export function judgeRaise(existing: StoredException | null, ref: RaiseDetails, severity: Severity, hasOrder: boolean): RaiseDecision {
    if (!existing) return { action: "create" };
    const evidence = ref.evidence ?? existing.evidence;
    const reason = ref.reason ?? existing.reason;
    if (existing.status === "RESOLVED") {
        const changed = !!ref.evidence && !!existing.evidence && isNewEvidence(existing.evidence, ref.evidence);
        if (!hasOrder || changed || ref.reopen) return { action: "reopen", evidence, reason };
        // ponytail: a row with no stored evidence adopts the first it sees, so a further
        // refund between its resolution and the next daily pass does not reopen it.
        return evidence !== existing.evidence ? { action: "adoptEvidence", evidence } : { action: "leave" };
    }
    const escalated = severity === "CRITICAL" && existing.severity !== "CRITICAL";
    if (escalated || evidence !== existing.evidence || reason !== existing.reason) return { action: "update", evidence, reason, escalated };
    return { action: "leave" };
}

const disputeCount = (evidence: string) => Number(/;disputes=(\d+)/.exec(evidence)?.[1] ?? 0);

/** Evidence differs in more than a fall in its dispute count: a won dispute is not a new event. */
function isNewEvidence(stored: string, next: string): boolean {
    const rest = (evidence: string) => evidence.replace(/;disputes=\d+/, "");
    return rest(stored) !== rest(next) || disputeCount(next) > disputeCount(stored);
}

/** What the Board reads on an order the membership pass can tie to no application. */
export const MEMBERSHIP_ATTR_UNREADABLE = "The order's Membership_Process_ID attribute is not a number, so it names no application.";
export const membershipProcessMissing = (processId: number) => `The order names application #${processId}, which does not exist.`;
export const membershipSeveralPending = (processIds: number[]) =>
    `The order came without checkout link attributes, and the buyer's household has ${processIds.length} applications awaiting payment (${processIds.map((id) => `#${id}`).join(", ")}). Which one it pays for is unknown.`;
