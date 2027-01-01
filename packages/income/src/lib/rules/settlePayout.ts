import { faultTextColumn, type FindOrCreateResult, type PostFailure } from "@checkin/quickbooks";
import type { QbDeposit } from "../../contract";
import type { PayoutReconciliation } from "../../generated/prisma/client";
import { PayoutReconciliationStatus } from "../../generated/prisma/enums";
import type { IncomeAuditAction } from "../audit";
import { RECON_KIND, RECON_ORIGIN, RECON_RESOLUTION, nextNote, type PayoutChange, type ReconKind } from "./reconciliation";

/** What a payout's call to QuickBooks came back with. `own`: the app's own deposit, found by looking up its key. */
export type PayoutAnswer =
  | Exclude<FindOrCreateResult, { kind: "found" }>
  | { kind: "found"; via: "key" | "amount"; deposit: QbDeposit }
  | { kind: "own"; deposit: QbDeposit }
  | { kind: "conflict"; note: string }
  | { kind: "throttled" };

type RowData = PayoutChange["data"];

/** What a payout's settle step writes, and the outcome it reports. `writes` says whether the row changes and whether the change is audited. */
export type Settlement =
  | { writes: "nothing"; outcome: "waiting" }
  | { writes: "row"; outcome: "throttled" | "waiting"; data: RowData }
  | { writes: "row and audit"; outcome: "posted" | "matched" | "queued" | "failed"; data: RowData; action: IncomeAuditAction; reason?: string };

/** A deposit the post saw, held as created (its key) or matched. */
function holdingData(d: QbDeposit, origin: string): RowData {
  return {
    status: origin === RECON_ORIGIN.CREATED ? PayoutReconciliationStatus.POSTED : PayoutReconciliationStatus.MATCHED,
    kind: null,
    resolution: RECON_RESOLUTION.AUTO,
    origin,
    reason: null,
    qbNote: null,
    depositId: d.id,
    depositTxnDate: d.txnDate,
    depositTotalCents: d.totalCents,
  };
}

/** What finance reads on a failed post: a refusal's fault codes and request id, never the fault text; else the error. */
function failureNote(f: PostFailure): string {
  if (!f.codes) return f.error.slice(0, 500);
  const codes = f.codes.length ? `code ${f.codes.join(", ")}` : "no fault code";
  return `QuickBooks refused: ${codes} (request ${f.requestId ?? "unknown"})`;
}

/**
 * What a post does with its payout once QuickBooks has answered. `current` is the row as read
 * under its lock, and `claimHeld` whether it still carries this post's claim. `writeDate` is the
 * date of the deposit the post built, `closedNote` the queue note for a payout dated in closed
 * books, and `leaveForNextRun` whether a failure is tried again instead of going to finance.
 */
export function settlePayout({ current, claimHeld, answer, writeDate, closedNote, leaveForNextRun, now }: {
  current: Pick<PayoutReconciliation, "payoutNetCents" | "qbNote" | "qbTransientFailures" | "qbFirstFailedAt">;
  claimHeld: boolean;
  answer: PayoutAnswer;
  writeDate: string | null;
  closedNote: string;
  leaveForNextRun: boolean;
  now: Date;
}): Settlement {
  if (!claimHeld) {
    // Another post took the payout over; a deposit this one created is now finance's to void or link.
    if (answer.kind !== "created") return { writes: "nothing", outcome: "waiting" };
    const note = `app entry ${answer.id} may need voiding: its post lost the payout to another`;
    // The claim on the row is the other post's, so it stays.
    return { writes: "row and audit", outcome: "failed", action: "reconciliation.lost_claim", data: { qbNote: nextNote(current.qbNote, null, note) }, reason: note };
  }

  // An outcome that sets a note keeps any warning about another stray app entry on the row.
  const settle = (outcome: "posted" | "matched" | "queued" | "failed", action: IncomeAuditAction, data: RowData, reason?: string): Settlement => {
    const note = data.qbNote === undefined ? {} : { qbNote: nextNote(current.qbNote, data.depositId ?? null, data.qbNote) };
    const transient = outcome === "failed" ? {} : { qbTransientFailures: 0 };
    return { writes: "row and audit", outcome, action, data: { qbFaultText: null, qbFirstFailedAt: null, ...transient, ...data, ...note, postClaimedAt: null }, reason };
  };
  const toQueue = (kind: ReconKind, note: string | null) =>
    settle("queued", "reconciliation.opened", { status: PayoutReconciliationStatus.OPEN, kind, reason: null, qbNote: note }, note ?? undefined);

  switch (answer.kind) {
    case "created":
      return settle("posted", "reconciliation.posted", {
        status: PayoutReconciliationStatus.POSTED,
        kind: null,
        resolution: RECON_RESOLUTION.AUTO,
        origin: RECON_ORIGIN.CREATED,
        reason: null,
        qbNote: null,
        depositId: answer.id,
        depositTxnDate: writeDate,
        depositTotalCents: current.payoutNetCents,
      });
    case "own":
      // The total is the one expected, not the deposit's own, so reconcile raises a deposit at another amount.
      return settle("posted", "reconciliation.posted", { ...holdingData(answer.deposit, RECON_ORIGIN.CREATED), depositTotalCents: current.payoutNetCents });
    case "found":
      return answer.via === "key"
        ? settle("posted", "reconciliation.posted", holdingData(answer.deposit, RECON_ORIGIN.CREATED))
        : settle("matched", "reconciliation.matched", holdingData(answer.deposit, RECON_ORIGIN.MATCHED));
    case "ambiguous":
      return toQueue(RECON_KIND.AMBIGUOUS_DEPOSIT, null);
    case "conflict":
      return toQueue(RECON_KIND.AMBIGUOUS_DEPOSIT, answer.note);
    case "closed":
      return toQueue(RECON_KIND.NO_DEPOSIT, closedNote);
    case "needs-finance":
      return toQueue(RECON_KIND.NO_DEPOSIT, null);
    case "throttled":
      return { writes: "row", outcome: "throttled", data: { postClaimedAt: null } };
    case "failed":
      if (leaveForNextRun) {
        return { writes: "row", outcome: "waiting", data: { postClaimedAt: null, qbTransientFailures: current.qbTransientFailures + 1 } };
      }
      return settle(
        "failed",
        "reconciliation.post_failed",
        { status: PayoutReconciliationStatus.OPEN, kind: RECON_KIND.POST_FAILED, reason: failureNote(answer), qbFaultText: faultTextColumn(answer), qbFirstFailedAt: current.qbFirstFailedAt ?? now },
        answer.error,
      );
  }
}
