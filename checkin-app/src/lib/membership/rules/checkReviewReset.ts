import type { AttestationResult, Prisma } from "@/generated/prisma/client";
import { awaitingBgReview, type ProcessKind, type ProcessStatus } from "@/lib/membership/lifecycle";
import { jsonField } from "@/lib/membership/rules/jsonField";
import type { CalendarDay } from "@/lib/time";

type Review = { kind: ProcessKind; status: ProcessStatus; bgConsentAt: Date | null; bgClearedAt: Date | null };

const refuse = <C extends string>(code: C, message: string) => ({ code, message });

/** Why a reviewer can't withdraw their decision, or null when they can. `ownResult` is what they decided, null when they decided nothing. */
export function undoRefusal(review: Review, ownResult: AttestationResult | null) {
    if (ownResult === null) return refuse("not_undoable", "You have no attestation on this application to undo.");
    if (ownResult !== "APPROVE") return refuse("not_undoable", "A rejection cannot be undone. Ask the board to reset the review.");
    if (review.bgClearedAt) return refuse("not_undoable", "This background check has already cleared, so the approval cannot be undone.");
    if (!awaitingBgReview.has({ kind: review.kind, status: review.status, bgConsentAt: !!review.bgConsentAt, bgClearedAt: false })) {
        return refuse("wrong_phase", "This application is no longer awaiting background-check review.");
    }
    return null;
}

/**
 * Why the Board can't ask for this reset, or null when it can. `blockedByCheckReview`
 * matters only for a BLOCKED household application. Whether a check review is at a step
 * a reset reaches is `resetTarget`'s to say.
 */
export function resetRequestRefusal(
    process: { kind: ProcessKind; status: ProcessStatus; subjectPersonId: number | null; requestedForHouseholdId: number | null },
    blockedByCheckReview: boolean,
    wrongPerson: boolean,
) {
    const isReview = process.kind === "PERSON_BG";
    if (!isReview && (process.status !== "BLOCKED" || blockedByCheckReview)) {
        return refuse("wrong_phase", "This application is decided by its people's check reviews. Reset the person's check review instead.");
    }
    if (wrongPerson && (!isReview || process.requestedForHouseholdId === null || process.subjectPersonId === null)) {
        return refuse("invalid_input", "Only a check review a household asked for, with a person named, can be reset as the wrong person.");
    }
    return null;
}

/** The step a reset leaves the review at, and whether it clears the person named. `checkStarted` matters only when it is BLOCKED. */
export function resetTarget(review: Review & BlockedResetRow & { subjectPersonId: number | null }, checkStarted: boolean, wrongPerson: boolean) {
    const blocked = review.status === "BLOCKED";
    if (!blocked && !awaitingBgReview.has({ kind: review.kind, status: review.status, bgConsentAt: !!review.bgConsentAt, bgClearedAt: !!review.bgClearedAt })) {
        return { ok: false as const, ...refuse("wrong_phase", "This background-check review is neither blocked nor still in progress.") };
    }
    return {
        ok: true as const,
        status: blocked ? blockedResetStatus(review, checkStarted) : review.status,
        clearsSubject: wrongPerson && review.subjectPersonId !== null,
    };
}

/** Why the Board can't act on a review whose household is denied. */
export const deniedReviewRefusal = (verb: "reset" | "closed" | "reopened") =>
    `This household has been denied membership, so its background-check review cannot be ${verb}.`;

/** Why a check review that still carries a rejection can't be closed: closing would lose it. */
export const HELD_REJECTION_CLOSE_REFUSAL = "This check review still carries a rejection, so it cannot be closed. It needs a decision from two new reviewers.";

export const WRONG_PERSON_CLOSE = "closed: opened for the wrong person";

/** The review's last close from its audit rows, newest first, if that close was the Board's wrong-person close; else null. */
export function lastWrongPersonClose<Row extends { newData: Prisma.JsonValue | null }>(rows: readonly Row[]): Row | null {
    const close = rows.find((r) => jsonField(r.newData, "status") === "ARCHIVED");
    return close && jsonField(close.newData, "action") === WRONG_PERSON_CLOSE ? close : null;
}

/**
 * Why a review closed as opened for the wrong person can't be reopened, or null when it
 * can: a later review, or a check date on or after the close's day (the date has no
 * time), has settled what this one was for. `checkDates` are those of everyone it would
 * count against.
 */
export function reopenRefusal(laterReviewId: number | null, checkDates: (Date | null)[], closedOn: CalendarDay) {
    if (laterReviewId !== null) return refuse("wrong_phase", `Another check review (#${laterReviewId}) has been opened since, so this one cannot be reopened.`);
    if (checkDates.some((d) => d !== null && d >= closedOn)) {
        return refuse("wrong_phase", "A check this review was for has cleared since it was closed, so it cannot be reopened.");
    }
    return null;
}

export type BlockedResetRow = {
    kind: string;
    paidAt: Date | null;
    contractSignedAt: Date | null;
};

/**
 * The step a BLOCKED review or application resumes at when its block is lifted. A
 * check review returns to waiting for review. A paid, signed household application
 * waits at PENDING_BG_CLEARANCE whatever its check track says: payment is never asked
 * for again. Any other
 * goes back to the external step when its check is not started
 * (`householdCheckStarted`) or the agreement is missing, so it never reaches payment
 * or activation unsigned; an unpaid one otherwise goes to PENDING_PAYMENT.
 */
export function blockedResetStatus(process: BlockedResetRow, checkStarted: boolean): ProcessStatus {
    return process.kind === "PERSON_BG" ? "PENDING_BG_REVIEW"
        : process.paidAt && process.contractSignedAt ? "PENDING_BG_CLEARANCE"
        : !checkStarted || !process.contractSignedAt ? "PENDING_EXTERNAL_ACTION"
        : "PENDING_PAYMENT";
}
