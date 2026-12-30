// What the caller may do on each expense line, and what the line waits on otherwise. Pure: the
// page draws only these acts, so every eligibility rule an act depends on lives here.
import { LineItemOwnerApprovalStatus } from "../generated/prisma/enums";
import type { ExpenseState } from "../db/schema";
import { APPROVABLE_STATUSES as APPROVABLE, CLOSED_STATES, SEATS, approvalRefusal, approvesAsStandIn, availableSigners, blockedSeats, boardAuthorizationRefusal, signoffRefusal, systemApproved, systemApproves, takesBoardSeat, type FilledSeat, type Seat, type SignoffFacts } from "./signoff";
import type { LineHold } from "./signoff-facts";

export type LineAct = "approve" | "sign" | "raise-exception" | "reject-exception" | "assign-bucket";

export interface LineAction {
  act: LineAct;
  /** The seat a `sign` fills. */
  seat?: Seat;
  /**
   * True on at most one act per line: the button on the line. The rest go under More. A line waits
   * on the caller, for every count and list, only when one of its acts is primary.
   */
  primary: boolean;
  /** The server refuses the act without a note: an exception's, or a Board stand-in's reason. */
  noteRequired: boolean;
}

export interface LineActionsCaller {
  id: number;
  isFinance: boolean;
}

export interface LineActionsExpense {
  state: ExpenseState;
  backfill: boolean;
  /** A reimbursement whose reimbursee is not yet named. */
  reimburseeUnknown: boolean;
}

export interface LineActionsInput {
  caller: LineActionsCaller;
  expense: LineActionsExpense;
  /** The line's bucket approval row; null when the line has none. */
  approval: { status: LineItemOwnerApprovalStatus; budgetOwnerId: number | null; bucketFinal?: boolean } | null;
  facts: SignoffFacts;
  filled: FilledSeat[];
  /** The line's unfilled seats, then the Board's approval when the expense needs it. */
  holds: LineHold[];
}

export interface LineActions {
  actions: LineAction[];
  awaiting: string[];
}

const SEAT_NAME: Record<Seat, string> = { SUBMITTER: "Submitter", TREASURER: "Treasurer", BOARD: "Board" };

/** Everyone who could take some part on the line. */
function pool(facts: SignoffFacts): number[] {
  return [...new Set([facts.submitterId, ...facts.approvers, ...facts.finance, ...facts.board])];
}

/** Whether `id` may approve the line: the approve service's checks, the order included. */
function mayApprove(input: LineActionsInput, id: number): boolean {
  const { expense, approval } = input;
  return expense.state === "owner_approval" && !!approval && APPROVABLE.has(approval.status) && approvalRefusal(input.facts, input.filled, id) === null;
}

/** Whether `id` approves the line as one of its bucket approvers, not as a Board stand-in. */
function approvesAsApprover(input: LineActionsInput, id: number): boolean {
  return mayApprove(input, id) && !approvesAsStandIn(input.facts, id);
}

/** Whether the caller may sign `seat`: the sign-off service's checks, in its order. */
function maySign(input: LineActionsInput, seat: Seat, id: number): boolean {
  return signoffRefusal(input.facts, input.filled, seat, id) === null;
}

/** FINANCE may still move a system-approved line to another bucket: until its Treasurer seat is signed. */
function movable({ expense, facts, filled }: LineActionsInput): boolean {
  return !expense.backfill && !CLOSED_STATES.has(expense.state) && systemApproved(facts) && !filled.some((f) => f.seat === "TREASURER");
}

/** The acts the caller may take on one line, with the main act marked. */
function callerActs(input: LineActionsInput): LineAction[] {
  const { caller, expense, approval, facts } = input;
  const conflicted = facts.conflicted.includes(caller.id);
  const acts: LineAction[] = [];
  const add = (act: LineAct, extra: Partial<LineAction> = {}) => acts.push({ act, primary: false, noteRequired: false, ...extra });

  if (mayApprove(input, caller.id)) add("approve", { noteRequired: approvesAsStandIn(facts, caller.id) && !facts.orgLevel });
  if (approval) {
    const deciding = expense.state === "owner_approval";
    const approver = facts.approvers.includes(caller.id);
    // Choosing a bucket is open to a conflicted FINANCE holder; raising or rejecting an exception is not.
    const excepts = !systemApproves(facts.kind, facts.orgLevel) && !approval.bucketFinal && (approver || caller.isFinance);
    if (!conflicted && deciding && !expense.reimburseeUnknown && APPROVABLE.has(approval.status) && excepts) add("raise-exception", { noteRequired: true });
    if (caller.isFinance && deciding && approval.status === LineItemOwnerApprovalStatus.exception_raised) {
      add("assign-bucket");
      if (!conflicted) add("reject-exception", { noteRequired: true });
    }
    if (caller.isFinance && expense.state === "assign_ownership" && approval.budgetOwnerId === null) add("assign-bucket");
    else if (caller.isFinance && movable(input)) add("assign-bucket");
  }

  if (!expense.backfill && !CLOSED_STATES.has(expense.state) && !expense.reimburseeUnknown) {
    // The submitter seat is signed by confirming the receipt, never from this page.
    for (const seat of SEATS) {
      if (seat !== "SUBMITTER" && input.holds.includes(seat) && maySign(input, seat, caller.id)) add("sign", { seat });
    }
  }

  markPrimary(input, acts);
  return acts;
}

/**
 * The main act. On a line with an exception raised it is Assign bucket. Otherwise it is the
 * caller's part on the line (the approval or a seat); a bucket fix stands alone when the caller has
 * no part to take. A Board stand-in's approval is the main act only when no bucket approver can
 * approve the line. The caller has at most one part: the approval, the Treasurer seat and the
 * Board seat open one after another (`orderRefusal`).
 */
function markPrimary(input: LineActionsInput, acts: LineAction[]): void {
  const assign = acts.find((a) => a.act === "assign-bucket");
  if (input.approval?.status === LineItemOwnerApprovalStatus.exception_raised && assign) {
    assign.primary = true;
    return;
  }
  const others = pool(input.facts).filter((id) => id !== input.caller.id);
  const standingIn = approvesAsStandIn(input.facts, input.caller.id) && others.some((id) => approvesAsApprover(input, id));
  const part = acts.find((a) => a.act === "sign" || (a.act === "approve" && !standingIn));
  if (part) part.primary = true;
  // Moving a system-approved line is a fix, never the part a line waits on.
  else if (assign && !movable(input)) assign.primary = true;
}

/** The Treasurer seat goes to a Board member standing in: no FINANCE holder can sign it. */
function standIn(facts: SignoffFacts, filled: FilledSeat[], seat: Seat): boolean {
  return seat === "TREASURER" && availableSigners(facts, filled, seat).length === 0;
}

/** The line is in the approval step, its reimbursee named and its approval not yet given. */
function approvalOpen({ expense, approval }: LineActionsInput): boolean {
  return expense.state === "owner_approval" && !expense.reimburseeUnknown && !!approval && APPROVABLE.has(approval.status);
}

/**
 * Whether the line's approval is the next step and only a Board member can give it: an org-level
 * line, or one no bucket approver may approve. A reimbursement line waits for its submitter first.
 */
export function approvalWaitsOnBoard(input: LineActionsInput): boolean {
  if (!approvalOpen(input)) return false;
  if (input.facts.kind === "reimbursement" && !input.filled.some((f) => f.seat === "SUBMITTER")) return false;
  return !input.facts.approvers.some((id) => approvesAsApprover(input, id));
}

/** Plain status for each open seat or hold the caller has no act on. */
function awaiting(input: LineActionsInput, acts: LineAction[]): string[] {
  const { expense, approval, facts, filled } = input;
  if (expense.backfill) return ["Booked before the app; no sign-off"];
  if (CLOSED_STATES.has(expense.state)) return [];
  const out: string[] = [];
  if (approval?.bucketFinal && APPROVABLE.has(approval.status)) out.push("Finance made this bucket final");
  if (approvalOpen(input) && !acts.some((a) => a.act === "approve")) {
    // Whether a bucket approver could approve once the person reimbursed has confirmed, which comes first.
    const confirmed = filled.some((f) => f.seat === "SUBMITTER")
      ? input
      : { ...input, filled: [...filled, { seat: "SUBMITTER" as const, signerUserId: facts.reimburseeId ?? facts.submitterId }] };
    const approver = facts.approvers.some((id) => approvesAsApprover(confirmed, id));
    out.push(approver ? "Awaiting approval" : facts.orgLevel ? "Awaiting a Board member's approval" : "Awaiting a Board stand-in");
  }
  if (expense.reimburseeUnknown) out.push("Held until finance names the reimbursee");
  const blocked = blockedSeats(facts, filled);
  for (const seat of SEATS) {
    if (!input.holds.includes(seat) || acts.some((a) => a.seat === seat)) continue;
    if (blocked.includes(seat)) out.push("Held: no one without a conflict can sign");
    else if (seat === "BOARD" && !facts.approved && takesBoardSeat(facts) && !facts.boardSeat) out.push("Board approval after the line is approved");
    else if (standIn(facts, filled, seat)) out.push("Awaiting a Board stand-in");
    else out.push(`Awaiting ${SEAT_NAME[seat]}`);
  }
  if (input.holds.includes("BOARD_APPROVAL")) out.push("Held until the Board's approval is recorded");
  return [...new Set(out)];
}

/** The caller's acts on one line and what it waits on otherwise. */
export function lineActions(input: LineActionsInput): LineActions {
  const actions = callerActs(input);
  return { actions, awaiting: awaiting(input, actions) };
}

/** Which Finance review tab a signature lands in. */
export type SignatureTab = "toSign" | "board";

/**
 * The tab an act's signature belongs to: a FINANCE holder's Treasurer seat is To sign; the Board
 * seat, and a Treasurer seat a Board member takes when no FINANCE holder can, are the Board tab's.
 * Any other act is neither.
 */
export function signatureTab(facts: SignoffFacts, action: LineAction, callerId: number): SignatureTab | null {
  if (action.act !== "sign") return null;
  if (action.seat === "TREASURER") return facts.finance.includes(callerId) ? "toSign" : "board";
  return action.seat === "BOARD" ? "board" : null;
}

export interface BoardAuthorizationInput {
  callerId: number;
  expense: LineActionsExpense & { boardAuthorization: string | null };
  factsByLine: SignoffFacts[];
  boardApprovalNeeded: boolean;
}

/** Whether the caller may record the Board authorization: the recording service's checks. */
export function mayRecordBoardAuthorization({ callerId, expense, factsByLine, boardApprovalNeeded }: BoardAuthorizationInput): boolean {
  if (expense.backfill || CLOSED_STATES.has(expense.state) || expense.boardAuthorization !== null) return false;
  if (!factsByLine.some((f) => f.boardSeat) && !boardApprovalNeeded) return false;
  if (expense.reimburseeUnknown) return false;
  return boardAuthorizationRefusal(factsByLine, callerId) === null;
}
