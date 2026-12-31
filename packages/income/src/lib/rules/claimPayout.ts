import type { PayoutReconciliation } from "../../generated/prisma/client";
import { PayoutReconciliationStatus } from "../../generated/prisma/enums";
import { RECON_KIND } from "./reconciliation";

/** Whether a post takes its payout. `attemptedBefore` is the attempt stamp from before this claim: null when no earlier post may have created the deposit. */
export type PayoutClaim =
  | { kind: "refused" }
  | {
      kind: "claimed";
      data: Pick<PayoutReconciliation, "postClaimedAt" | "qbCreateAttemptedAt" | "qbFirstFailedAt">;
      attemptedBefore: Date | null;
    };

const isStuck = (r: Pick<PayoutReconciliation, "status" | "kind">) =>
  r.status === PayoutReconciliationStatus.OPEN && (r.kind === RECON_KIND.POST_FAILED || r.kind === RECON_KIND.OVER_CAP);

/**
 * Whether a post may take its payout, and what taking it writes. `current` is the row as read
 * under the reconcile lock, `claimed` whether another post holds it, and `sameDeposit` whether it
 * still carries the deposit the write was built from.
 */
export function claimPayout({ current, postable, claimed, sameDeposit, gate, now }: {
  current: Pick<PayoutReconciliation, "status" | "kind" | "payoutDate" | "qbCreateAttemptedAt" | "qbFirstFailedAt" | "updatedAt">;
  postable: boolean;
  claimed: boolean;
  sameDeposit: boolean;
  gate: { mayCreate: boolean; closedThrough: string };
  now: Date;
}): PayoutClaim {
  if (!postable || claimed || !sameDeposit) return { kind: "refused" };
  // Only a post that may create marks the attempt: one that can only match leaves nothing to find later.
  const mayLand = gate.mayCreate && current.payoutDate > gate.closedThrough;
  return {
    kind: "claimed",
    data: {
      postClaimedAt: now,
      qbCreateAttemptedAt: current.qbCreateAttemptedAt ?? (mayLand ? now : null),
      // Claiming moves updatedAt, so a stuck payout with no first-failure time takes the one it was listed with.
      qbFirstFailedAt: isStuck(current) ? (current.qbFirstFailedAt ?? current.updatedAt) : null,
    },
    attemptedBefore: current.qbCreateAttemptedAt,
  };
}
