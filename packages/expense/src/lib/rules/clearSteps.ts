import { LineItemOwnerApprovalStatus, type ExpenseQbMatchState } from "../../generated/prisma/enums";
import { qbStatesWhere } from "../qb-match-states";
import { missingSeats, type FilledSeat, type Seat, type SignoffFacts } from "../signoff";

/** A step on a line, in the order of its signatures: the submitter seat, the approval, the Treasurer seat. */
export type ClearedStep = "SUBMITTER" | "APPROVAL" | "TREASURER";

/** The seats signed at or after each step. */
const SEATS_FROM: Record<ClearedStep, readonly Seat[]> = {
  SUBMITTER: ["SUBMITTER", "TREASURER", "BOARD"],
  APPROVAL: ["TREASURER", "BOARD"],
  TREASURER: ["TREASURER", "BOARD"],
};

/** Open states past owner approval; an expense in one returns to owner approval when an approval reopens. */
const PAST_OWNER_APPROVAL = new Set(["capital_review", "set_depreciation_cycle", "qb_pending", "qb_on_hold", "qb_error"]);

/** The capital steps, which never go back: a capital decision is final once its review opens. */
const CAPITAL_STEPS = new Set(["capital_review", "set_depreciation_cycle"]);

/** QuickBooks match states once the entry is (or is being) booked; nothing before it reopens then. */
const IN_QUICKBOOKS = new Set(qbStatesWhere("inQuickBooks"));

/** What clearing a step does to an expense's lines. */
export interface ClearPlan<S, A> {
  /** Frozen lines to audit, each with the seats it keeps. */
  frozenToLog: { lineItemId: number; kept: string }[];
  voided: S[];
  reopened: A[];
  /** Whether the expense returns to owner approval. */
  goesBack: boolean;
}

/**
 * What clearing `from` and every later step does to the target lines. A fully signed line is
 * frozen: it keeps its approval and seats, and is logged unless the first of its `keptRows`, given
 * newest first, names the same seats. `seats` and `approvals` keep their order in the plan.
 */
export function clearPlan<S extends { lineItemId: number; seat: string }, A extends { lineItemId: number; status: LineItemOwnerApprovalStatus }>({
  targets, from, state, facts, filled, keptRows, seats, approvals,
}: {
  targets: number[];
  from: ClearedStep;
  state: string;
  facts: Map<number, SignoffFacts>;
  filled: Map<number, FilledSeat[]>;
  keptRows: { lineItemId: number | null; valueBefore: string | null }[];
  seats: S[];
  approvals: A[];
}): ClearPlan<S, A> {
  const isFrozen = (id: number) => {
    const lineFacts = facts.get(id);
    return lineFacts !== undefined && missingSeats(lineFacts, filled.get(id) ?? []).length === 0;
  };
  const frozenToLog = targets
    .filter(isFrozen)
    .map((lineItemId) => ({ lineItemId, kept: (filled.get(lineItemId) ?? []).map((f) => f.seat).sort().join(",") }))
    .filter(({ lineItemId, kept }) => keptRows.find((r) => r.lineItemId === lineItemId)?.valueBefore !== kept);

  const cleared = new Set(targets.filter((id) => !isFrozen(id)));
  const seatsCleared: readonly string[] = SEATS_FROM[from];
  const voided = seats.filter((s) => cleared.has(s.lineItemId) && seatsCleared.includes(s.seat));
  const reopened = from === "TREASURER" ? [] : approvals.filter((a) => cleared.has(a.lineItemId) && a.status === LineItemOwnerApprovalStatus.approved);
  return { frozenToLog, voided, reopened, goesBack: reopened.length > 0 && PAST_OWNER_APPROVAL.has(state) };
}

/** Why an expense past owner approval cannot go back to it, or null when it can. */
export function goBackRefusal({ state, qbMatchState, qbTxnId, hasCapitalLine }: {
  state: string;
  qbMatchState: ExpenseQbMatchState;
  qbTxnId: string | null;
  hasCapitalLine: boolean;
}): string | null {
  if (IN_QUICKBOOKS.has(qbMatchState) || qbTxnId !== null) return "The expense is already in QuickBooks; correct it there";
  if (CAPITAL_STEPS.has(state) || hasCapitalLine) return "The expense's capital review has opened; it cannot go back";
  return null;
}

/**
 * The match state an expense takes when its unposted outbox row is cleared. Finance's skip is
 * final, so going back never makes the expense postable again.
 */
export function clearedMatchState(qbMatchState: ExpenseQbMatchState): "SKIPPED" | "UNMATCHED" {
  return qbMatchState === "SKIPPED" ? "SKIPPED" : "UNMATCHED";
}
