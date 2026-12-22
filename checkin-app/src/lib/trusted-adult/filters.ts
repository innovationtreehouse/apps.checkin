import type { Prisma } from "@/generated/prisma/client";
import { calendarDayIn, dayStartIn } from "@/lib/time";

/** The day a review instant falls on in the organisation's zone, "yyyy-mm-dd". For reviewBy: the approval's last day. */
export function reviewDay(instant: Date | string, timeZone: string): string {
    return calendarDayIn(instant, timeZone).toISOString().slice(0, 10);
}

/**
 * The earliest reviewBy still in force at `now`. An approval holds through the end of the
 * organisation's day its reviewBy falls on, so that is the start of the current day.
 */
export function earliestLiveReviewBy(now: Date, timeZone: string): Date {
    return dayStartIn(calendarDayIn(now, timeZone), timeZone);
}

/**
 * The ONE definition of "authorized at the front desk right now": the adult has an
 * APPROVED review whose last day has not ended. Authorization is a property of the
 * ADULT, not of a single review. /operational, the deny notice, and the expiry sweep
 * all read it; the household and board pages use isAuthorizedApproval on rows they hold.
 */
export function authorizedReview(now: Date, timeZone: string): Prisma.TrustedAdultReviewWhereInput {
    return { status: "APPROVED", reviewBy: { gte: earliestLiveReviewBy(now, timeZone) } };
}

/** authorizedReview for a row already loaded, including one serialized to the browser. */
export function isAuthorizedApproval(review: { status: string; reviewBy: Date | string | null }, now: Date, timeZone: string): boolean {
    return review.status === "APPROVED" && review.reviewBy !== null && new Date(review.reviewBy) >= earliestLiveReviewBy(now, timeZone);
}

/** The one relevant fact about an APPROVED review for the expiry question. */
export type ApprovalExpiry = { trustedAdultId: number; reviewBy: Date | null };

/**
 * "Is this ADULT's authorization running out?" — answered once per adult, not per
 * review. Renewal never retires the prior approval, so an adult routinely carries
 * several APPROVED rows; the current authorization is the one with the LATEST
 * reviewBy. Collapse each adult's approvals to that row and keep only the ones
 * still in force whose reviewBy is no later than warnThreshold. An adult who
 * renewed early — a newer approval outliving the old row — drops out, because the
 * old row is no longer their current authorization.
 *
 * The warning email and todo-counts both read this so they cannot drift. Pass in
 * ALL of an adult's APPROVED reviews (unfiltered by the window), or the latest
 * cannot be identified; the caller may pre-scope to adults with a candidate.
 *
 * On a reviewBy tie the first row in `approvals` wins (kept), so pass them id-asc
 * for a deterministic winner — matters only to which row the sweep stamps.
 */
export function expiringApprovals<T extends ApprovalExpiry>(approvals: T[], now: Date, warnThreshold: Date, timeZone: string): T[] {
    const earliest = earliestLiveReviewBy(now, timeZone);
    const currentByAdult = new Map<number, T>();
    for (const r of approvals) {
        if (!r.reviewBy) continue;
        const cur = currentByAdult.get(r.trustedAdultId);
        if (!cur || r.reviewBy > cur.reviewBy!) currentByAdult.set(r.trustedAdultId, r);
    }
    return [...currentByAdult.values()].filter((r) => r.reviewBy! >= earliest && r.reviewBy! <= warnThreshold);
}
