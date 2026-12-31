import type { QbDeposit } from "../../contract";
import type { PayoutReconciliation } from "../../generated/prisma/client";
import { PayoutReconciliationStatus } from "../../generated/prisma/enums";
import { RECON_KIND, RECON_ORIGIN, RECON_RESOLUTION } from "./reconciliation";

/** Why finance's action is refused, as the HTTP status and message the caller throws. */
interface Refusal {
  kind: "refused";
  status: number;
  message: string;
}

const refused = (status: number, message: string): Refusal => ({ kind: "refused", status, message });

/** The kind a row keeps once finance settles it: only PAYOUT_NOT_PAID, which drift checks read. */
export const settledKind = (row: Pick<PayoutReconciliation, "kind">) => (row.kind === RECON_KIND.PAYOUT_NOT_PAID ? row.kind : null);

/**
 * Whether finance's match or skip must first look in QuickBooks for the app's own deposit, and the
 * attempt stamp to look from. `claimed` says whether a post holds the payout.
 */
export function ownLookup(
  row: Pick<PayoutReconciliation, "status" | "kind" | "qbCreateAttemptedAt">,
  claimed: boolean,
): Refusal | { kind: "not needed" } | { kind: "look"; since: Date } {
  if (claimed) return refused(409, "The payout is being posted; try again shortly");
  // A drifted payout's attempt is the one that booked the drifted deposit; finance decides it.
  if (!row.qbCreateAttemptedAt || row.kind === RECON_KIND.DRIFT) return { kind: "not needed" };
  if (row.status !== PayoutReconciliationStatus.OPEN) return refused(409, "Already resolved");
  return { kind: "look", since: row.qbCreateAttemptedAt };
}

type MatchData = Pick<
  PayoutReconciliation,
  | "status"
  | "kind"
  | "qbFaultText"
  | "qbFirstFailedAt"
  | "qbTransientFailures"
  | "resolution"
  | "origin"
  | "reason"
  | "qbNote"
  | "postClaimedAt"
  | "depositId"
  | "depositTxnDate"
  | "depositTotalCents"
>;

/**
 * Whether finance may match a payout to the deposit they picked, and what the match writes besides
 * who resolved it and when. `deposit` is absent when it is not an unclaimed candidate, `current` is
 * the row as read under the reconcile lock, `ownKey` says whether the deposit carries this payout's
 * key, and `reason` is finance's trimmed reason.
 */
export function manualMatch({ deposit, current, claimed, ownKey, reason }: {
  deposit: QbDeposit | undefined;
  current: Pick<PayoutReconciliation, "status" | "kind" | "payoutNetCents"> | null;
  claimed: boolean;
  ownKey: boolean;
  reason: string | null;
}): Refusal | { kind: "matched"; data: MatchData } {
  if (!deposit) return refused(422, "Deposit is not an unclaimed candidate for this payout");
  if (current?.status !== PayoutReconciliationStatus.OPEN || claimed) return refused(409, "Already resolved");
  if (deposit.totalCents !== current.payoutNetCents && !reason) {
    return refused(400, "A reason is required when the deposit amount differs from the payout");
  }
  return {
    kind: "matched",
    data: {
      status: PayoutReconciliationStatus.RESOLVED,
      kind: settledKind(current),
      qbFaultText: null,
      qbFirstFailedAt: null,
      qbTransientFailures: 0,
      resolution: RECON_RESOLUTION.MANUAL,
      origin: ownKey ? RECON_ORIGIN.CREATED : RECON_ORIGIN.MATCHED,
      reason,
      qbNote: null,
      postClaimedAt: null,
      depositId: deposit.id,
      depositTxnDate: deposit.txnDate,
      depositTotalCents: deposit.totalCents,
    },
  };
}
