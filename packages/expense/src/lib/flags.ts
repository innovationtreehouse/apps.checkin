// Finance reviews: a judgment with nothing else to record it, decided on the expense with a note.
import type { DriftField, PostedEntry } from "./expense-qb-drift";
export const FLAG_KINDS = ["QB_DUPLICATE_TO_VOID", "QB_DRIFT", "QB_POST_HELD"] as const;
export type FlagKind = (typeof FLAG_KINDS)[number];
export type FlagAudience = "FINANCE" | "BOARD";

/** Kinds nothing raises any more; the queue reads their conditions from the expense. */
export const RETIRED_FLAG_KINDS = [
  "TAX_ATTACHED",
  "THRESHOLD_CROSSED",
  "CAPITAL_EQUIPMENT",
  "MISSING_RECEIPT",
  "NON_EVERYDAY",
  "COI",
  "REIMBURSEE_UNKNOWN",
  "QB_POST_FAILED",
  "QB_OVER_CAP",
  "QB_NO_CLASS",
] as const;

export const FLAG_AUDIENCE: Record<FlagKind, FlagAudience> = {
  QB_DUPLICATE_TO_VOID: "FINANCE",
  QB_DRIFT: "FINANCE",
  QB_POST_HELD: "FINANCE",
};

export function isFlagKind(kind: string): kind is FlagKind {
  return (FLAG_KINDS as readonly string[]).includes(kind);
}

/** What the duplicate path writes into a QB_DUPLICATE_TO_VOID review's detail. */
export const NEEDS_VOIDING = "needs voiding";

/** The three questions finance decides as a review, each with a required note: every kept kind. */
export const REVIEW_KINDS = FLAG_KINDS;
export type ReviewKind = FlagKind;

/** The review a flag row asks for, or null for a row of a retired kind. */
export function reviewKindOf(flag: { kind: string }): ReviewKind | null {
  return isFlagKind(flag.kind) ? flag.kind : null;
}

/** The expense's stored receipt review (ExpenseReceiptReview), or null when the receipt sent none. */
export interface StoredReceiptReview {
  taxReviewRequired: boolean | null;
  reasons: readonly string[];
  approvedTaxCents: number | null;
}

/**
 * Tax waits on finance when the receipt org's settings hold it for review and no receipt finance
 * approval covers that amount. A receipt that did not say whether review applies is held.
 */
export function taxNeedsFinance(taxCents: number, review: StoredReceiptReview | null): boolean {
  if (taxCents <= 0 || review?.taxReviewRequired === false) return false;
  return !(review?.reasons.includes("tax") && review.approvedTaxCents === taxCents);
}

/** A QB_DRIFT review's Posted column: the expected entry's value for each drift field. */
export function postedValues(expected: PostedEntry | null): Record<DriftField, unknown> {
  return {
    missing: "present",
    amount: expected?.amountCents,
    date: expected?.txnDate,
    key: expected?.key ?? null,
    accounts: expected?.accounts,
    vendor: expected?.vendorId,
  };
}
