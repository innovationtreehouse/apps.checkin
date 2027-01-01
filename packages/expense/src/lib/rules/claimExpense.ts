import type { PostFailure, PostGate, TxnWrite } from "@checkin/quickbooks";
import type { Built } from "../../qb-write";
import type { OutboxHold } from "../signoff-facts";

/** Why an expense's outbox hold keeps it from posting, the first that applies, or null when nothing holds it. */
export function outboxHoldReason(hold: OutboxHold): string | null {
  if (hold.reimburseeUnknown) return "the reimbursee is unknown";
  if (hold.taxWaits) return "the expense's tax waits on finance";
  const reasons = [
    ...(hold.lines.some((h) => h !== "BOARD_APPROVAL") ? ["a line is missing a sign-off seat"] : []),
    ...(hold.lines.includes("BOARD_APPROVAL") ? ["the Board's approval of a purchase at or over the Board-review total is not recorded"] : []),
  ];
  return reasons.length > 0 ? reasons.join(", and ") : null;
}

/** Why an expense with this many lines not approved may not post, or null when every line is. The approval is the program approver's sign-off. */
export function unapprovedReason(unapproved: number): string | null {
  return unapproved > 0 ? "a line is not approved: it is pending, under exception, waiting for its new bucket's approver, or rejected" : null;
}

/** The step a post takes when its build made no entry. `release`: the state stays, and a stale claim is released. */
export type NoEntryStep =
  | { step: "fail"; failure: PostFailure }
  | { step: "settle"; outcome: "unpostable" | "queued"; state: "NEEDS_FINANCE" | "AMBIGUOUS"; note: string }
  | { step: "release"; outcome: "no_class"; note: string };

export function noEntryStep(built: Exclude<Built, { write: TxnWrite }>): NoEntryStep {
  if ("error" in built) return { step: "fail", failure: { error: built.error, failure: "bug" } };
  // Retrying cannot fix the expense's own data, so it waits for finance.
  if ("unpostable" in built) return { step: "settle", outcome: "unpostable", state: "NEEDS_FINANCE", note: built.unpostable };
  if ("queue" in built) return { step: "settle", outcome: "queued", state: "AMBIGUOUS", note: built.queue };
  return { step: "release", outcome: "no_class", note: "a line's bucket has no QuickBooks Class" };
}

/**
 * The first-create-attempt stamp a claim writes: the one already there, else `now` for a post that
 * may create its entry. A post that can only match leaves nothing to find later.
 */
export function attemptStamp({ attemptedAt, gate, date, now }: { attemptedAt: Date | null; gate: PostGate; date: string; now: Date }): Date | null {
  const mayLand = gate.mayCreate && date > gate.closedThrough;
  return attemptedAt ?? (mayLand ? now : null);
}
