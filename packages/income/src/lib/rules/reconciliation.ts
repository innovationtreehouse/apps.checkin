import type { MatchResult } from "@checkin/quickbooks";
import type { MirrorSource, QbDeposit } from "../../contract";
import type { PayoutReconciliation } from "../../generated/prisma/client";
import { PayoutReconciliationStatus } from "../../generated/prisma/enums";

export const RECON_KIND = {
  NO_DEPOSIT: "NO_DEPOSIT",
  AMBIGUOUS_DEPOSIT: "AMBIGUOUS_DEPOSIT",
  TXN_SUM_MISMATCH: "TXN_SUM_MISMATCH",
  DRIFT: "DRIFT",
  POST_FAILED: "POST_FAILED",
  /** Larger than the org's per-run cents cap: never auto-created; finance retries it. */
  OVER_CAP: "OVER_CAP",
  /**
   * Held: a sale's item is undecided, or its bucket is unusable. Never becomes NO_DEPOSIT;
   * each drain retries it and books it once finance closes the gap.
   */
  NEEDS_MAPPING: "NEEDS_MAPPING",
  /** A hand-loaded payout first seen after switch-on: the app never creates from one, so finance settles it. */
  HAND_LOADED: "HAND_LOADED",
  /**
   * A waiting payout no longer paid in the mirror once its window ran out. A settled row keeps
   * this kind, so the unpaid payout finance settled does not drift back to the queue.
   */
  PAYOUT_NOT_PAID: "PAYOUT_NOT_PAID",
} as const;
export type ReconKind = (typeof RECON_KIND)[keyof typeof RECON_KIND];

/** Kinds that clear on their own: the row goes back to waiting once the mirror agrees, if never attempted. */
const CLEARING_KINDS: (string | null)[] = [RECON_KIND.TXN_SUM_MISMATCH, RECON_KIND.HAND_LOADED, RECON_KIND.PAYOUT_NOT_PAID];

export const RECON_RESOLUTION = { AUTO: "AUTO", MANUAL: "MANUAL", DISMISSED: "DISMISSED" } as const;

/** Where the deposit a row holds came from: found in QuickBooks, or created by income. */
export const RECON_ORIGIN = { MATCHED: "matched", CREATED: "created" } as const;

/** The app entry a stray-entry warning names ("may need voiding", "is not linked"), or null for any other note. */
export function strayEntryOf(note: string | null): string | null {
  return /^app entry (\S+) (?:may need voiding|is not linked)/.exec(note ?? "")?.[1] ?? null;
}

/**
 * The app note a payout carries once it holds `depositId` and adds `next`: a warning about a
 * different stray app entry stays until finance answers it; every other note is replaced.
 */
export function nextNote(current: string | null, depositId: string | null, next: string | null): string | null {
  const stray = strayEntryOf(current);
  const kept = stray && stray !== depositId ? current : null;
  return [...new Set([kept, next].filter((n): n is string => !!n))].join("; ") || null;
}

/** The queue note on an attempted payout a deposit fits by amount: its own deposit may sit outside the window. */
export const ATTEMPTED_MATCH_NOTE = "a deposit fits by amount, but the app may already have booked this payout; matching checks for the app's own deposit first";

/** The queue note on an attempted payout whose net changed: a deposit the app booked would carry the old net. */
export const ATTEMPTED_NET_NOTE = "the payout's net changed after the app tried to book it, so the app may have booked the old amount; matching checks for the app's own deposit first";

/** A deposit income expects, normalised for matching: a paid mirror payout, or another lane's expected deposit. */
export interface PayoutFact {
  depositSource: string;
  payoutGid: string;
  payoutDate: string;
  netCents: number;
  sumMismatch: boolean;
  /** Where the mirror row came from; null for another lane's expected deposit. */
  source: MirrorSource | null;
}

/** Whether matching still decides this row: it waits for a deposit, or is open for a reason a deposit can settle. */
export function awaitsDeposit(row: Pick<PayoutReconciliation, "status" | "kind">): boolean {
  return row.status === PayoutReconciliationStatus.WAITING || (row.status === PayoutReconciliationStatus.OPEN && row.kind !== RECON_KIND.DRIFT);
}

/** What one matching run changes on a payout's row, and how it is audited and counted. */
export interface PayoutChange {
  action: "reconciliation.posted" | "reconciliation.matched" | "reconciliation.opened" | "reconciliation.waiting" | "reconciliation.needs_mapping";
  data: Partial<Omit<PayoutReconciliation, "expected">>;
  reason?: string;
  counts?: "matched" | "opened";
}

/**
 * What a matching run does with one expected deposit, or null to leave its row as it is. `row`
 * is absent on a payout's first run, and otherwise passes `awaitsDeposit` and is not held by a post.
 * `match` is null when the payout's transactions don't sum to its net, which is never matched;
 * `matched` is the deposit it found. `seenAfterOn` payouts wait for the drain to create them.
 */
export function judgePayout({ fact, row, match, matched, windowElapsed, seenAfterOn }: {
  fact: PayoutFact;
  row: PayoutReconciliation | undefined;
  match: MatchResult | null;
  matched: QbDeposit | undefined;
  windowElapsed: boolean;
  seenAfterOn: boolean;
}): PayoutChange | null {
  const { WAITING, OPEN, POSTED, MATCHED } = PayoutReconciliationStatus;
  const open = row?.status === OPEN;
  const payoutNetCents = fact.netCents;
  const newlyOpened = open ? undefined : "opened";

  if (match?.kind === "found") {
    // An attempted payout's own deposit may sit outside the window, so it never matches by amount
    // here: the drain's post or finance's match looks up its own deposit first.
    if (match.via === "amount" && row?.qbCreateAttemptedAt) {
      if (open ? row.kind === RECON_KIND.AMBIGUOUS_DEPOSIT : !windowElapsed) return null;
      return {
        action: "reconciliation.opened",
        data: { status: OPEN, kind: RECON_KIND.AMBIGUOUS_DEPOSIT, qbFaultText: null, qbFirstFailedAt: null, payoutNetCents, qbNote: nextNote(row.qbNote, null, ATTEMPTED_MATCH_NOTE) },
        reason: ATTEMPTED_MATCH_NOTE,
        counts: newlyOpened,
      };
    }
    if (!matched) throw new Error(`matched deposit ${match.id} is not in the read`);
    const created = match.via === "key";
    return {
      action: created ? "reconciliation.posted" : "reconciliation.matched",
      data: {
        status: created ? POSTED : MATCHED,
        kind: null,
        resolution: RECON_RESOLUTION.AUTO,
        origin: created ? RECON_ORIGIN.CREATED : RECON_ORIGIN.MATCHED,
        depositId: matched.id,
        depositTxnDate: matched.txnDate,
        depositTotalCents: matched.totalCents,
        payoutNetCents,
        postClaimedAt: null,
        reason: null,
        qbFaultText: null,
        qbFirstFailedAt: null,
        qbTransientFailures: 0,
        qbNote: nextNote(row?.qbNote ?? null, matched.id, null),
      },
      counts: "matched",
    };
  }

  // A failed or over-cap create stays parked until a deposit turns up or finance retries.
  if (row?.kind === RECON_KIND.POST_FAILED || row?.kind === RECON_KIND.OVER_CAP) return null;
  // An attempted payout sent to finance as ambiguous stays there: the app may have booked it.
  if (row?.qbCreateAttemptedAt && open && row.kind === RECON_KIND.AMBIGUOUS_DEPOSIT) return null;
  // A held payout is outside the window's clock; it tracks the payout's net while it waits.
  if (row?.kind === RECON_KIND.NEEDS_MAPPING) {
    if (row.payoutNetCents === payoutNetCents) return null;
    return { action: "reconciliation.needs_mapping", data: { payoutNetCents }, reason: "payout_amount" };
  }

  // Inside the window an unfound payout waits in the outbox for drainIncomeOutbox. An
  // ambiguous one never waits there: it goes straight to finance and is never created.
  // A hand-loaded payout seen after switch-on can never be created, so it has nothing to wait for.
  const handLoaded = seenAfterOn && fact.source === "hand_loaded";
  if (!fact.sumMismatch && !windowElapsed && !handLoaded && match?.kind !== "ambiguous") {
    if (!row) return { action: "reconciliation.waiting", data: {} };
    if (open) {
      // Never attempted, so no deposit of the app's can have landed.
      if (row.qbCreateAttemptedAt || !CLEARING_KINDS.includes(row.kind)) return null;
      return { action: "reconciliation.waiting", data: { status: WAITING, kind: null, qbFaultText: null, payoutNetCents }, reason: `${row.kind} cleared` };
    }
    if (row.payoutNetCents === payoutNetCents) return null;
    if (!row.qbCreateAttemptedAt) return { action: "reconciliation.waiting", data: { payoutNetCents }, reason: "payout_amount" };
    return {
      action: "reconciliation.opened",
      data: { status: OPEN, kind: RECON_KIND.AMBIGUOUS_DEPOSIT, qbFaultText: null, payoutNetCents, qbNote: nextNote(row.qbNote, null, ATTEMPTED_NET_NOTE) },
      reason: ATTEMPTED_NET_NOTE,
      counts: "opened",
    };
  }

  const kind = fact.sumMismatch
    ? RECON_KIND.TXN_SUM_MISMATCH
    : match?.kind === "ambiguous"
      ? RECON_KIND.AMBIGUOUS_DEPOSIT
      : handLoaded
        ? RECON_KIND.HAND_LOADED
        : RECON_KIND.NO_DEPOSIT;
  if (open && row.kind === kind && row.payoutNetCents === payoutNetCents) return null;
  return { action: "reconciliation.opened", data: { status: OPEN, kind, payoutNetCents, ...(row && { postClaimedAt: null }) }, counts: newlyOpened };
}
