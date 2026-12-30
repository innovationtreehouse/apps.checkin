import type { AttestationResult } from "@/generated/prisma/client";
import { sharesHousehold } from "@/lib/conflictOfInterest";
import type { HouseholdStatus } from "@/lib/membership/householdStatus";
import { awaitingBgReview, type ProcessKind, type ProcessStatus } from "@/lib/membership/lifecycle";

const REQUIRED_APPROVALS = 2;

/** A decision already on the review, with its reviewer's household as it stands now. */
type Attestation = { reviewerId: number; result: AttestationResult; reviewer: { householdId: number | null } };

type Review = { kind: ProcessKind; status: ProcessStatus; bgConsentAt: Date | null; bgClearedAt: Date | null; attestations: Attestation[] };

/** What a reviewer's decision does to this review: replaces their own rejection, is judged as a new decision, or is refused. */
export function reviewStep(review: Review, reviewerId: number, result: AttestationResult) {
    const refuse = (message: string) => ({ step: "refuse" as const, code: "wrong_phase" as const, message });
    if (review.kind !== "PERSON_BG") return refuse("This application is decided by its people's check reviews, not reviewed itself.");
    if (result === "APPROVE" && review.status === "BLOCKED" && review.attestations.some((a) => a.reviewerId === reviewerId && a.result === "REJECT")) {
        return { step: "switch" as const };
    }
    if (!awaitingBgReview.has({ kind: review.kind, status: review.status, bgConsentAt: !!review.bgConsentAt, bgClearedAt: !!review.bgClearedAt })) {
        return refuse("This background check is not awaiting review.");
    }
    return { step: "decide" as const };
}

/**
 * Why this reviewer can't add a decision, or null when they can. `lockedHouseholdId` is
 * the household the caller locked, and `householdId` the one read under that lock: only
 * while they match is the reviewer held in the household compared here, which is what
 * keeps two approvals in two households.
 */
export function attesterRefusal(reviewer: { id: number; householdId: number | null; lockedHouseholdId: number | null }, attestations: Attestation[]) {
    if (attestations.some((a) => a.reviewerId === reviewer.id)) {
        return { code: "already_attested" as const, message: "You have already reviewed this background check." };
    }
    if (reviewer.householdId !== reviewer.lockedHouseholdId) {
        return { code: "wrong_phase" as const, message: "Your household changed while you were reviewing. Reload and try again." };
    }
    if (attestations.some((a) => sharesHousehold(reviewer.householdId, a.reviewer.householdId))) {
        return { code: "same_household_reviewer" as const, message: "Another reviewer from your household has already reviewed this background check." };
    }
    return null;
}

/**
 * What a new decision brings the review to. `approvals` counts this one. An earlier
 * approver is re-checked against the person as they stand now: one who moved into the
 * person's household since approving no longer counts.
 */
export function attestOutcome(result: AttestationResult, subject: { id: number; householdId: number | null }, earlier: Attestation[]) {
    if (result === "REJECT") return { outcome: "block" as const };
    const approvers = earlier.filter((a) => a.result === "APPROVE");
    const approvals = approvers.length + 1;
    if (approvals < REQUIRED_APPROVALS) return { outcome: "wait" as const, approvals };
    if (approvers.some((a) => a.reviewerId === subject.id || sharesHousehold(a.reviewer.householdId, subject.householdId))) {
        return {
            outcome: "refuse" as const,
            code: "same_household_reviewer" as const,
            message: "An earlier approver is now in this person's household, so this review cannot clear. Ask the board to reset it.",
        };
    }
    return { outcome: "clear" as const };
}

/**
 * Whether a Volunteer Family tick marks the household that requested the review. Only a
 * review of one of its leads can. A household already marked, or denied and so unable to
 * change, is skipped, and the decision still lands.
 */
export function volunteerTick(
    householdId: number | null,
    subject: { householdId: number | null; isHouseholdLead: boolean } | null,
    membership: { id: number; status: HouseholdStatus; isVolunteerFamily: boolean } | null,
) {
    const refuse = (message: string) => ({ tick: "refuse" as const, code: "invalid_input" as const, message });
    if (householdId === null) return refuse("This background check was not requested by a household, so it cannot mark a Volunteer Family.");
    if (subject?.householdId !== householdId || !subject.isHouseholdLead) return refuse("Only a review of one of the household's leads can mark a Volunteer Family.");
    if (!membership) return refuse("The household this check was requested for has no membership to mark.");
    if (membership.isVolunteerFamily || membership.status === "DENIED") return { tick: "skip" as const };
    return { tick: "mark" as const, householdId, membershipId: membership.id };
}
