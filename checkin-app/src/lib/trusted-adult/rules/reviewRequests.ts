import type { TrustedAdult, TrustedAdultReview } from "@/generated/prisma/client";
import { validateContact } from "@/lib/trusted-adult/contact";
import { isAuthorizedApproval, renewalOpenBefore, RENEWAL_LEAD_DAYS, reviewDay } from "@/lib/trusted-adult/filters";

export interface ResubmitInput {
    trustedAdultName: string;
    trustedAdultPhone?: string | null;
    trustedAdultEmail?: string | null;
    /** The family's board-facing explanation of what the adult may/may not do. */
    familyContext: string;
}

/** Why a request is turned down: a `TrustedAdultError`'s code and message. */
export type RequestRefusal = { code: "bad_input" | "wrong_phase" | "already_open"; message: string };

/** What a family tells the board about an adult, trimmed; a contact left blank is null. */
export type AdultFacts = { name: string; phone: string | null; email: string | null; context: string };

const badInput = (message: string): RequestRefusal => ({ code: "bad_input", message });
const wrongPhase = (message: string): RequestRefusal => ({ code: "wrong_phase", message });

/** The facts a family entered. Name, a phone or email, and context are all required. */
export function adultInput(input: ResubmitInput): { ok: true; adult: AdultFacts } | ({ ok: false } & RequestRefusal) {
    const name = input.trustedAdultName?.trim();
    if (!name) return { ok: false, ...badInput("The trusted adult's name is required.") };
    const contact = validateContact({ phone: input.trustedAdultPhone, email: input.trustedAdultEmail });
    if ("error" in contact) return { ok: false, ...badInput(contact.error) };
    const context = input.familyContext?.trim();
    if (!context) return { ok: false, ...badInput("Tell the board what this adult may or may not do.") };
    return { ok: true, adult: { name, phone: contact.phone, email: contact.email, context } };
}

type LatestReview = Pick<TrustedAdultReview, "status"> | null;

/** An adult has one review in flight at a time. */
export function openReviewRefusal(latest: LatestReview): RequestRefusal | null {
    return latest?.status === "PENDING_BOARD_REVIEW" || latest?.status === "PENDING_SUBJECT_ACTION"
        ? { code: "already_open", message: "A review for this trusted adult is already in progress." }
        : null;
}

/** Why an adult can't be renewed, or null. `approvedUntil` is the latest end of an approval still in force. */
export function renewalRefusal({ latest, householdDenied, approvedUntil, now, timeZone }: {
    latest: LatestReview; householdDenied: boolean; approvedUntil: Date | null; now: Date; timeZone: string;
}): RequestRefusal | null {
    const open = openReviewRefusal(latest);
    if (open) return open;
    if (householdDenied) return wrongPhase("This household has been denied membership, so this trusted adult cannot be renewed.");
    // A renewal adds a year to the current end, so it opens only once the expiry warning window does.
    if (approvedUntil && approvedUntil >= renewalOpenBefore(now, timeZone)) {
        return wrongPhase(`This approval runs until ${reviewDay(approvedUntil, timeZone)}. You can renew it from ${RENEWAL_LEAD_DAYS} days before then.`);
    }
    return null;
}

type Proposal = Pick<TrustedAdultReview, "proposedName" | "proposedPhone" | "proposedEmail" | "proposedContext">;
type AdultOnFile = Pick<TrustedAdult, "trustedAdultName" | "trustedAdultPhone" | "trustedAdultEmail" | "familyContext">;

/**
 * What a family's answer to the board writes on the review: the reply when given, and all
 * four facts when any differs from what the board last saw. Needs a reply, a change, or both.
 */
export function answeredChanges({ latest, householdDenied, adult, next, reply }: {
    latest: (Pick<TrustedAdultReview, "id" | "status"> & Proposal) | null; householdDenied: boolean; adult: AdultOnFile; next: AdultFacts; reply: string | null;
}): { ok: true; reviewId: number; changed: boolean; answer: Partial<Proposal> & { familyReply?: string } } | ({ ok: false } & RequestRefusal) {
    if (latest?.status !== "PENDING_SUBJECT_ACTION") {
        return { ok: false, ...wrongPhase("The board hasn't asked for more information on this trusted adult.") };
    }
    if (householdDenied) {
        return { ok: false, ...wrongPhase("This household has been denied membership, so this answer cannot be sent to the board.") };
    }
    // A proposal stands whole: a null contact on it means none, never the adult's own.
    const current = latest.proposedName == null
        ? { name: adult.trustedAdultName, phone: adult.trustedAdultPhone, email: adult.trustedAdultEmail, context: adult.familyContext }
        : { name: latest.proposedName, phone: latest.proposedPhone, email: latest.proposedEmail, context: latest.proposedContext };
    const changed = (Object.keys(current) as (keyof AdultFacts)[]).some((k) => next[k] !== current[k]);
    if (!changed && !reply) return { ok: false, ...badInput("Add a reply for the board or change the details.") };
    return {
        ok: true,
        reviewId: latest.id,
        changed,
        answer: {
            ...(reply ? { familyReply: reply } : {}),
            ...(changed ? { proposedName: next.name, proposedPhone: next.phone, proposedEmail: next.email, proposedContext: next.context } : {}),
        },
    };
}

/** Why the board can't undo the decision on a review, or null: only the latest one's denial or approval in force. */
export function resetRefusal({ review, latestId, householdDenied, now, timeZone }: {
    review: Pick<TrustedAdultReview, "id" | "status" | "reviewBy" | "proposedName">; latestId: number | undefined; householdDenied: boolean; now: Date; timeZone: string;
}): RequestRefusal | null {
    if (latestId !== review.id) return wrongPhase("This review is out of date — reload the page.");
    if (review.status === "REVOKED") return wrongPhase("This trusted adult was withdrawn or revoked — the household has to resubmit them.");
    // A lapsed approval counts as expired before the sweep flips it.
    if (review.status === "EXPIRED" || (review.status === "APPROVED" && !isAuthorizedApproval(review, now, timeZone))) {
        return wrongPhase("This approval has expired — the family renews it, and the renewal comes to the Board as a new review.");
    }
    if (review.status !== "APPROVED" && review.status !== "DENIED") return wrongPhase("Only an approved or denied review can be reset.");
    if (review.status === "APPROVED" && review.proposedName != null) {
        return wrongPhase("This approved change is already on the trusted adult, so it can't be reset. Revoke the approval and the family resubmits.");
    }
    if (householdDenied) return wrongPhase("This household has been denied membership, so its trusted-adult review cannot be reset.");
    return null;
}
