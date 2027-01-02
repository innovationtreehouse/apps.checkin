import type { TrustedAdultDecisionKind, TrustedAdultReviewStatus } from "@/generated/prisma/client";

export interface Review {
    id: number;
    kind: string;
    status: TrustedAdultReviewStatus;
    decision: TrustedAdultDecisionKind | null;
    decisionNote: string | null;
    sharedNote: string | null;
    effectiveFrom: string | null;
    reviewBy: string | null;
    proposedName: string | null;
    proposedPhone: string | null;
    proposedEmail: string | null;
    proposedContext: string | null;
    familyReply: string | null;
    createdAt: string;
}
export interface PersonRef {
    id: number;
    name: string | null;
    email: string | null;
}
export interface HouseholdRef {
    id: number;
    name: string | null;
    householdMembers: PersonRef[];
}
export interface TrustedAdult {
    id: number;
    trustedAdultName: string | null;
    trustedAdultPhone: string | null;
    trustedAdultEmail: string | null;
    familyContext: string;
    createdAt: string;
    household: HouseholdRef | null;
    trustedAdultPerson: (PersonRef & { householdId: number }) | null;
    reviews: Review[];
}

export interface NotePrompt {
    title: string;
    reviewId: number;
    /** Resolves true once the server accepted the note, false when it refused or never answered. */
    onSubmit: (note: string) => Promise<boolean>;
}

export const STATUS_COLORS: Record<TrustedAdultReviewStatus, string> = {
    PENDING_BOARD_REVIEW: "yellow",
    PENDING_SUBJECT_ACTION: "orange",
    APPROVED: "green",
    DENIED: "red",
    EXPIRED: "gray",
    REVOKED: "gray",
    SUPERSEDED: "gray",
};
export const label = (s: string) => s.replace(/_/g, " ");

// The board needs to know the LAST DECISION on a trusted adult so it can update it —
// not merely whether this row is a "renewal". A withdrawal is an interim state that
// must NOT hide the prior decision: DENIED → withdrawn → resubmitted should still read
// "Previously denied", not "Renewal". `decision` survives a withdrawal (withdraw only
// flips status to REVOKED), so walking the reviews before the in-flight one for the
// first non-null `decision` gives the true last board decision and skips withdraw-only
// (decision-less) states. Null → a fresh disclosure or a plain withdraw+resubmit, where
// the board needs no prior-decision context.
export const PRIOR_DECISION_META: Record<TrustedAdultDecisionKind, { text: string; color: string }> = {
    APPROVE: { text: "Renewal", color: "blue" },
    DENY: { text: "Previously denied", color: "red" },
    REQUEST_INFO: { text: "Previously: more info requested", color: "orange" },
};

export function priorDecisionReview(reviews: Review[]): Review | null {
    // reviews are id-desc; reviews[0] is the current/in-flight review.
    for (let i = 1; i < reviews.length; i++) {
        if (reviews[i].decision) return reviews[i];
    }
    return null;
}

export const daysBetween = (aIso: string, bIso: string) =>
    Math.round((new Date(aIso).getTime() - new Date(bIso).getTime()) / 86400000);
