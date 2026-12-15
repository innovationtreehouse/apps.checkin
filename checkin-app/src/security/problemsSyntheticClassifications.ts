/**
 * Non-Prisma response models the System Status Problems list ships through
 * handler() (the catalogSyntheticClassifications.ts pattern).
 *
 * ProblemRetryResult — one item's outcome from Retry or Retry all (POST
 * /api/system-status/problems/retry): the step, the stuck row's id as the
 * caller sent it, whether the step ran, and, when Retry dismissed the item
 * unsent, a fixed reason naming why it is no longer owed. All `internal`. No
 * error text: a library's error can be `personal`, and the item's own page
 * shows it under that page's access.
 *
 * ProblemDismissResult — one item's outcome from Dismiss (POST
 * /api/system-status/problems/dismiss): the step, the stuck row's id as the
 * caller sent it, and whether it left the list. All `internal`, and no error
 * text, for the same reason.
 *
 * Hand-authored, not generated: this describes an API response, not a table.
 * This is a security-boundary artifact — changes ship in a boundary PR.
 */
export const classifications = {
  ProblemRetryResult: {
    step: "internal",
    id: "internal",
    ok: "internal",
    dismissed: "internal",
  },
  ProblemDismissResult: {
    step: "internal",
    id: "internal",
    ok: "internal",
  },
} as const;

export const relations = {} as const;

// Finance marks: the fields whose presence in a response makes it a logged finance view.
export const marks = {} as const;
