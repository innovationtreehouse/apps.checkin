/** A receipt state in plain words. A plain module, so server code can read it as well as the screens. */
export const STATE_LABELS: Record<string, string> = {
  ocr_queued: "Waiting to be read",
  auto_upload: "Reading",
  uploaded: "Processing",
  ocr_failed: "Couldn't read",
  duplicate_flagged: "Possible duplicate",
  validation_failed: "Totals don't add up",
  submitter_review: "Needs submitter review",
  financial_review: "Finance review",
  flow_error: "Error",
  discarded: "Discarded",
  rejected: "Rejected",
  receipt_finalized: "Receipt finalized",
};

/** A receipt discarded while its duplicate flag stood open: clearing a flag empties `duplicateFlaggedAt`. */
export function isDiscardedDuplicate(r: { state: string; duplicateFlaggedAt?: string | Date | null }): boolean {
  return r.state === "discarded" && r.duplicateFlaggedAt != null;
}

/** A receipt's state in plain words, naming a duplicate discard as one; a receipt back with its submitter tells them it needs their review. */
export function receiptStateLabel(r: Parameters<typeof isDiscardedDuplicate>[0], { viewerIsSubmitter }: { viewerIsSubmitter: boolean }): string {
  if (isDiscardedDuplicate(r)) return "Discarded as a duplicate";
  if (r.state === "submitter_review" && viewerIsSubmitter) return "Needs your review";
  return STATE_LABELS[r.state] ?? r.state;
}
