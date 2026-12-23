import { ExpenseHoldStatus, LineItemOwnerApprovalStatus } from "../generated/prisma/enums";
import type { Expense } from "../generated/prisma/client";
import type { Db, Tx } from "../db";
import { getExpenseRuntime } from "../runtime";
import { CLOSED_STATES, isEveryday, lineKind, reimburseeUnknown, withinEverydayLimits, missingSeats, needsBoardApproval, needsBoardSeat, type FilledSeat, type Seat, type SignoffFacts, type StepSigner } from "./signoff";
import type { ExpenseSettings } from "../contract";
import { readExpenseSettings } from "../services/settingsService";
import { writeAudit } from "./audit";
import { advanceWorkflowInTx, type Actor } from "./workflow-engine";
import { ServiceError } from "@checkin/component-kit";
import { liveIds } from "./livePeople";
import { taxWaitsOnFinance } from "./reasons";

type SignoffExpense = Pick<
  Expense,
  | "id"
  | "orgId"
  | "submitterId"
  | "reimburseePersonId"
  | "needsReimbursement"
  | "receiptTotalCents"
  | "noteInLieuOfReceipt"
  | "boardAuthorization"
  | "everydayWithinLimits"
>;

type Parties = { submitterId: number; reimburseePersonId: number | null };

/** The submitter and the reimbursee when known. */
function partiesOf(expense: Parties): number[] {
  return expense.reimburseePersonId === null ? [expense.submitterId] : [expense.submitterId, expense.reimburseePersonId];
}

/** The parties as the live people they name, and whether one of them names nobody live. */
function resolveParties(expense: Parties, live: Map<number, number | null>): { parties: number[]; unresolved: boolean } {
  const stored = partiesOf(expense);
  const parties = stored.flatMap((id) => live.get(id) ?? []);
  return { parties, unresolved: parties.length < stored.length };
}

/**
 * The conflict rule: the person is a party or in a party's household. A party naming nobody live
 * cannot be checked, so everyone is conflicted. `household` is read only when the parties alone do not decide.
 */
async function conflictedOn(
  { parties, unresolved }: { parties: number[]; unresolved: boolean },
  personId: number,
  household: (parties: number[]) => number[] | Promise<number[]>,
): Promise<boolean> {
  return unresolved || parties.includes(personId) || (await household(parties)).includes(personId);
}

/** Whether the person is conflicted on the expense, in one liveIds and at most one householdOf read. */
export async function isConflicted(expense: Parties, personId: number): Promise<boolean> {
  const resolved = resolveParties(expense, await liveIds(partiesOf(expense)));
  return conflictedOn(resolved, personId, (parties) => getExpenseRuntime().signoff.householdOf(parties));
}

/** The ids of the expenses the person is conflicted on, as isConflicted decides, in one liveIds and one householdsOf read. */
export async function conflictedExpenses(expenses: (Parties & { id: string })[], personId: number): Promise<Set<string>> {
  if (expenses.length === 0) return new Set();
  const live = await liveIds(expenses.flatMap(partiesOf));
  const resolved = expenses.map((e) => ({ id: e.id, ...resolveParties(e, live) }));
  const households = await getExpenseRuntime().signoff.householdsOf([...new Set(resolved.flatMap((e) => (e.unresolved ? [] : e.parties)))]);
  const conflicted = await Promise.all(resolved.map((e) => conflictedOn(e, personId, (parties) => parties.flatMap((id) => households.get(id) ?? []))));
  return new Set(resolved.filter((_, i) => conflicted[i]).map((e) => e.id));
}

/**
 * The expense's frozen Everyday amount check. An expense frozen at intake keeps its result; one
 * with none freezes now against the current limits, and a concurrent freeze's result wins. A
 * read-only caller gets the check against the current limits and freezes nothing.
 */
async function frozenWithinLimits(db: Db, expense: SignoffExpense, unitPricesCents: number[], readOnly: boolean, settings: () => Promise<ExpenseSettings>): Promise<boolean> {
  if (expense.everydayWithinLimits !== null) return expense.everydayWithinLimits;
  const limits = await settings();
  const withinLimits = withinEverydayLimits({ receiptTotalCents: expense.receiptTotalCents, unitPricesCents }, limits);
  if (readOnly) return withinLimits;
  await db.expense.updateMany({
    where: { id: expense.id, everydayWithinLimits: null },
    data: { everydayWithinLimits: withinLimits, everydayTotalLimitCents: limits.everydayTotalLimitCents, everydayItemLimitCents: limits.everydayItemLimitCents },
  });
  return (await db.expense.findUniqueOrThrow({ where: { id: expense.id }, select: { everydayWithinLimits: true } })).everydayWithinLimits!;
}

/** A line's bucket approval, as the sign-off rules and the line's acts read it. */
export interface LineApproval {
  lineItemId: number;
  budgetOwnerId: number | null;
  status: LineItemOwnerApprovalStatus;
  decidedByUserId: number | null;
  bucketFinal: boolean;
}

/** One expense's sign-off state: each line's facts, filled seats and approval, and whether the expense waits for the Board's approval. */
export interface ExpenseSignoffFacts {
  byLine: Map<number, SignoffFacts>;
  filled: Map<number, FilledSeat[]>;
  approvals: Map<number, LineApproval>;
  boardApprovalNeeded: boolean;
}

const unique = (ids: number[]) => [...new Set(ids)];

/** Who signed a step, and their household when they signed; one without the signer was not recorded for them. */
interface Signing {
  userId: number;
  household: number[];
}

/** The signer's household as it stands now, the signer included: what a new signature records. */
export async function householdAtSigning(signerId: number): Promise<number[]> {
  return unique([signerId, ...(await getExpenseRuntime().signoff.householdOf([signerId]))]);
}

function groupBy<T>(rows: T[], key: (row: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const r of rows) out.set(key(r), [...(out.get(key(r)) ?? []), r]);
  return out;
}

/**
 * Sign-off facts for every line of the given expenses, read together: a fixed set of expense
 * queries and directory calls however many expenses, plus one bucketApprovers call per distinct
 * bucket and one isOrgMember call per distinct reimbursee. Everyone who signs a step is seated:
 * the lines' approvers, the seats' signers and whoever recorded the Board authorization (the Board
 * step); moving a line to a bucket signs none. A signer's household bars only those in it when they
 * signed: joining it later bars nobody and leaves the signature standing. `readOnly` is for counts, which must not freeze the
 * Everyday check. Every stored person is read as the live person they name. An expense with a party
 * naming nobody live has no approvers or role holders and no reimbursee to confirm, so nobody acts on it.
 */
export async function signoffFactsForExpenses(db: Db, expenses: SignoffExpense[], { readOnly = false } = {}): Promise<Map<string, ExpenseSignoffFacts>> {
  if (expenses.length === 0) return new Map();
  const dir = getExpenseRuntime().signoff;
  const ids = expenses.map((e) => e.id);
  const [lines, storedApprovals, storedSeats, storedRecorders, storedAudits, finance, board] = await Promise.all([
    db.expenseLineItem.findMany({ where: { expenseId: { in: ids } }, orderBy: { id: "asc" }, select: { id: true, expenseId: true, unitPriceCents: true } }),
    db.lineItemOwnerApproval.findMany({
      where: { expenseId: { in: ids } },
      select: { expenseId: true, lineItemId: true, budgetOwnerId: true, status: true, decidedByUserId: true, decidedByHousehold: true, bucketFinal: true },
    }),
    db.expenseLineSignoff.findMany({ where: { expenseId: { in: ids } }, select: { expenseId: true, lineItemId: true, seat: true, signerUserId: true, signerHousehold: true } }),
    db.expense.findMany({ where: { id: { in: ids } }, select: { id: true, boardAuthorizedByUserId: true, boardAuthorizedByHousehold: true } }),
    db.expenseAuditLog.findMany({
      where: { expenseId: { in: ids }, action: { in: ["reimbursee_set", "bucket_made_final"] } },
      orderBy: { id: "desc" },
      select: { expenseId: true, action: true, lineItemId: true, userId: true },
    }),
    dir.financeHolders(),
    dir.boardMembers(),
  ]);
  const live = await liveIds([
    ...expenses.flatMap(partiesOf),
    ...storedSeats.flatMap((s) => [s.signerUserId, ...s.signerHousehold]),
    ...storedApprovals.flatMap((a) => [...(a.decidedByUserId === null ? [] : [a.decidedByUserId]), ...a.decidedByHousehold]),
    ...storedRecorders.flatMap((r) => [...(r.boardAuthorizedByUserId === null ? [] : [r.boardAuthorizedByUserId]), ...r.boardAuthorizedByHousehold]),
    ...storedAudits.map((a) => a.userId),
  ]);
  const current = (id: number) => live.get(id) ?? id;
  const currentOrNull = (id: number | null) => (id === null ? null : current(id));
  const approvals = storedApprovals.map((a) => ({ ...a, decidedByUserId: currentOrNull(a.decidedByUserId) }));
  const seats = storedSeats.map((s) => ({ ...s, signerUserId: current(s.signerUserId) }));
  const recorders = storedRecorders.map((r) => ({ ...r, boardAuthorizedByUserId: currentOrNull(r.boardAuthorizedByUserId) }));
  const audits = storedAudits.map((a) => ({ ...a, userId: current(a.userId) }));
  const liveExpenses = expenses.map((e) => ({ ...e, submitterId: current(e.submitterId), reimburseePersonId: currentOrNull(e.reimburseePersonId) }));
  const unresolved = new Set(expenses.filter((e) => partiesOf(e).some((id) => live.get(id) == null)).map((e) => e.id));
  const reimbursees = unique(liveExpenses.flatMap((e) => (lineKind(e) === "reimbursement" && e.reimburseePersonId !== null ? [e.reimburseePersonId] : [])));
  const isMember = new Map(await Promise.all(reimbursees.map(async (id) => [id, await dir.isOrgMember(id)] as const)));
  const noAccount = new Set(await dir.withoutAccount(reimbursees));
  const bucketIds = unique(approvals.flatMap((a) => (a.budgetOwnerId === null ? [] : [a.budgetOwnerId])));
  const buckets = new Map(await Promise.all(bucketIds.map(async (id) => [id, await dir.bucketApprovers(id)] as const)));

  const signersOf = new Map<string, StepSigner[]>(ids.map((id) => [id, []]));
  const householdsAtSigning = new Map<string, Signing[]>(ids.map((id) => [id, []]));
  const signed = (expenseId: string, step: StepSigner["step"], userId: number, household: number[]) => {
    signersOf.get(expenseId)!.push({ step, userId });
    householdsAtSigning.get(expenseId)!.push({ userId, household: household.map(current) });
  };
  for (const r of recorders) if (r.boardAuthorizedByUserId !== null) signed(r.id, "BOARD", r.boardAuthorizedByUserId, r.boardAuthorizedByHousehold);
  for (const s of seats) signed(s.expenseId, s.seat as Seat, s.signerUserId, s.signerHousehold);
  for (const a of approvals) if (a.status === LineItemOwnerApprovalStatus.approved && a.decidedByUserId !== null) signed(a.expenseId, "APPROVAL", a.decidedByUserId, a.decidedByHousehold);

  const owners = [...buckets.values()].flatMap((b) => (b.owner === null ? [] : [b.owner]));
  const people = unique([...liveExpenses.flatMap(partiesOf), ...[...signersOf.values()].flat().map((s) => s.userId), ...owners]);
  const households = await dir.householdsOf(people);
  const householdOf = (id: number) => households.get(id) ?? [];
  // A signature with no household recorded, or one recorded for someone else, reads the signer's current household.
  const seatedBy = (s: Signing) => (s.household.includes(s.userId) ? s.household : householdOf(s.userId)).filter((id) => id !== s.userId);

  const settingsByOrg = new Map<string, Promise<ExpenseSettings>>();
  const settingsOf = (orgId: string) => () => {
    if (!settingsByOrg.has(orgId)) settingsByOrg.set(orgId, readExpenseSettings(db, orgId));
    return settingsByOrg.get(orgId)!;
  };
  const linesOf = groupBy(lines, (l) => l.expenseId);
  const approvalsOf = groupBy(approvals, (a) => a.expenseId);
  const seatsOf = groupBy(seats, (s) => s.expenseId);
  const auditsOf = groupBy(audits, (a) => a.expenseId);

  const out = new Map<string, ExpenseSignoffFacts>();
  for (const expense of liveExpenses) {
    const nobodyActs = unresolved.has(expense.id);
    const expenseLines = linesOf.get(expense.id) ?? [];
    const approvalOf = new Map((approvalsOf.get(expense.id) ?? []).map((a) => [a.lineItemId, a]));
    const signers = signersOf.get(expense.id)!;
    const parties = partiesOf(expense);
    const conflicted = unique([...parties, ...parties.flatMap(householdOf)]);
    const seated = unique(householdsAtSigning.get(expense.id)!.flatMap(seatedBy));
    const expenseAudits = auditsOf.get(expense.id) ?? [];
    const setter = expenseAudits.find((a) => a.action === "reimbursee_set")?.userId ?? null;
    const finalByConflicted = new Set(expenseAudits.filter((a) => a.action === "bucket_made_final" && conflicted.includes(a.userId)).map((a) => a.lineItemId));
    const kind = lineKind(expense);
    // A card charge, or a reimbursee not yet named, counts as a member.
    const reimburseeIsMember = kind === "reimbursement" && expense.reimburseePersonId !== null ? isMember.get(expense.reimburseePersonId)! : true;
    const settings = settingsOf(expense.orgId);
    const withinLimits = await frozenWithinLimits(db, expense, expenseLines.map((l) => l.unitPriceCents), readOnly, settings);
    const everyday = isEveryday({ withinLimits });
    const byLine = new Map(
      expenseLines.map((l) => {
        const approval = approvalOf.get(l.id);
        const bucket = approval?.budgetOwnerId ?? null;
        const b = bucket === null ? undefined : buckets.get(bucket);
        const approved = approval?.status === LineItemOwnerApprovalStatus.approved;
        const facts: SignoffFacts = {
          kind,
          submitterId: expense.submitterId,
          reimburseeId: nobodyActs ? null : expense.reimburseePersonId,
          approvers: nobodyActs ? [] : (b?.approvers ?? []),
          orgLevel: b?.orgLevel ?? false,
          reimburseeIsMember,
          reimburseeHasAccount: expense.reimburseePersonId !== null && !noAccount.has(expense.reimburseePersonId),
          reimburseeUnknown: kind === "reimbursement" && expense.reimburseePersonId === null,
          finance: nobodyActs ? [] : finance,
          board: nobodyActs ? [] : board,
          conflicted,
          ownerHousehold: !b || b.owner === null ? [] : unique([b.owner, ...householdOf(b.owner)]),
          reimburseeSetter: setter ?? (expense.reimburseePersonId === null ? null : expense.submitterId),
          seatedHouseholds: seated,
          boardSeat: needsBoardSeat(kind, everyday, b !== undefined && !b.orgLevel, expense.boardAuthorization),
          conflictedFinal: finalByConflicted.has(l.id),
          approved,
          approver: approved ? (approval?.decidedByUserId ?? null) : null,
          expenseSigners: signers,
        };
        return [l.id, facts] as const;
      }),
    );
    const filled = new Map<number, FilledSeat[]>();
    for (const r of seatsOf.get(expense.id) ?? []) filled.set(r.lineItemId, [...(filled.get(r.lineItemId) ?? []), { seat: r.seat as Seat, signerUserId: r.signerUserId }]);
    out.set(expense.id, {
      byLine,
      filled,
      approvals: approvalOf,
      boardApprovalNeeded: needsBoardApproval(expense, [...byLine.values()], await settings()),
    });
  }
  return out;
}

/**
 * Sign-off facts for each line of an expense, read once through the SignoffDirectory port.
 * `readOnly` is for counts, which must not freeze the Everyday check.
 */
export async function signoffFactsByLine(db: Db, expense: SignoffExpense, { readOnly = false } = {}): Promise<Map<number, SignoffFacts>> {
  return (await signoffFactsForExpense(db, expense, { readOnly })).byLine;
}

export async function filledSeatsByLine(db: Db, expenseId: string): Promise<Map<number, FilledSeat[]>> {
  const rows = await db.expenseLineSignoff.findMany({ where: { expenseId }, select: { lineItemId: true, seat: true, signerUserId: true } });
  const live = await liveIds(rows.map((r) => r.signerUserId));
  const out = new Map<number, FilledSeat[]>();
  for (const r of rows) out.set(r.lineItemId, [...(out.get(r.lineItemId) ?? []), { seat: r.seat as Seat, signerUserId: live.get(r.signerUserId) ?? r.signerUserId }]);
  return out;
}

export type LineHold = Seat | "BOARD_APPROVAL";

/** One expense's sign-off state, read as signoffFactsForExpenses reads it. */
export async function signoffFactsForExpense(db: Db, expense: SignoffExpense, opts: { readOnly?: boolean } = {}): Promise<ExpenseSignoffFacts> {
  return (await signoffFactsForExpenses(db, [expense], opts)).get(expense.id)!;
}

/** Whether the open expense waits for the Board's approval to be recorded. */
export async function waitsForBoardApproval(db: Db, expense: SignoffExpense & Pick<Expense, "stage" | "backfill">): Promise<boolean> {
  if (expense.backfill || CLOSED_STATES.has(expense.stage)) return false;
  return (await signoffFactsForExpense(db, expense, { readOnly: true })).boardApprovalNeeded;
}

/** What still holds a line: its unfilled seats, then the Board's approval when the expense needs it. */
export function lineHolds(approvalNeeded: boolean, facts: SignoffFacts, filled: FilledSeat[]): LineHold[] {
  return [...missingSeats(facts, filled), ...(approvalNeeded ? (["BOARD_APPROVAL"] as const) : [])];
}

/** Whether the stored expense's tax waits on finance; while it does, the expense neither closes nor posts. */
export async function storedTaxWaits(db: Db, expenseId: string): Promise<boolean> {
  const { taxCents, receiptReview, taxApproval } = await db.expense.findUniqueOrThrow({
    where: { id: expenseId },
    select: {
      taxCents: true,
      receiptReview: { select: { taxReviewRequired: true, reasons: true, approvedTaxCents: true } },
      taxApproval: { select: { taxCents: true } },
    },
  });
  return taxWaitsOnFinance(taxCents, receiptReview, taxApproval?.taxCents ?? null);
}

/** The expense fields `outboxHolds` reads. */
export const OUTBOX_HOLD_FIELDS = {
  id: true,
  orgId: true,
  stage: true,
  submitterId: true,
  reimburseePersonId: true,
  needsReimbursement: true,
  backfill: true,
  receiptTotalCents: true,
  noteInLieuOfReceipt: true,
  boardAuthorization: true,
  everydayWithinLimits: true,
} as const;

type OutboxExpense = SignoffExpense & Pick<Expense, "stage" | "backfill">;

/** What holds one expense out of the QB outbox; nothing holds it when every field is false or empty. */
export interface OutboxHold {
  reimburseeUnknown: boolean;
  taxWaits: boolean;
  lines: LineHold[];
}

/**
 * Each expense's outbox holds: tax waiting on finance, or, outside a backfill, an unknown
 * reimbursee or a line with an unfilled sign-off. Each clears when the missing step is done.
 */
export async function outboxHolds(db: Db, expenses: OutboxExpense[], { readOnly = false } = {}): Promise<Map<string, OutboxHold>> {
  if (expenses.length === 0) return new Map();
  const taxes = await db.expense.findMany({
    where: { id: { in: expenses.map((e) => e.id) } },
    select: {
      id: true,
      taxCents: true,
      receiptReview: { select: { taxReviewRequired: true, reasons: true, approvedTaxCents: true } },
      taxApproval: { select: { taxCents: true } },
    },
  });
  const taxWaits = new Set(taxes.filter((t) => taxWaitsOnFinance(t.taxCents, t.receiptReview, t.taxApproval?.taxCents ?? null)).map((t) => t.id));
  const signed = expenses.filter((e) => !e.backfill);
  const unsigned = await unsignedLinesForExpenses(db, signed, { readOnly });
  return new Map(
    expenses.map((e) => [
      e.id,
      {
        reimburseeUnknown: reimburseeUnknown(e),
        taxWaits: taxWaits.has(e.id),
        lines: [...(unsigned.get(e.id)?.values() ?? [])].flat(),
      },
    ]),
  );
}

/** Whether the hold keeps its expense out of the QB outbox. */
export function holdsOutbox(h: OutboxHold): boolean {
  return h.reimburseeUnknown || h.taxWaits || h.lines.length > 0;
}

/** The expenses the QB outbox holds back, by `outboxHolds`. */
export async function outboxHeldIds(db: Db, expenses: OutboxExpense[]): Promise<Set<string>> {
  const holds = await outboxHolds(db, expenses);
  return new Set([...holds].filter(([, h]) => holdsOutbox(h)).map(([id]) => id));
}

/**
 * Lines still missing a seat or the Board's approval. A held line keeps the whole expense out of
 * the QB outbox. The outbox commit settled a closed expense's Board seat and Board approval against
 * the facts of that moment, and no seat is signed or voided on it after, so neither holds it again.
 */
export async function unsignedLines(db: Db, expense: SignoffExpense & Pick<Expense, "stage">): Promise<Map<number, LineHold[]>> {
  return (await unsignedLinesForExpenses(db, [expense])).get(expense.id)!;
}

/** `unsignedLines` for each of the given expenses, read together. `readOnly` is for reads, which must not freeze the Everyday check. */
export async function unsignedLinesForExpenses(
  db: Db,
  expenses: (SignoffExpense & Pick<Expense, "stage">)[],
  { readOnly = false } = {},
): Promise<Map<string, Map<number, LineHold[]>>> {
  const facts = await signoffFactsForExpenses(db, expenses, { readOnly });
  const out = new Map<string, Map<number, LineHold[]>>();
  for (const expense of expenses) {
    const { byLine, filled, boardApprovalNeeded: approval } = facts.get(expense.id)!;
    const closed = expense.stage === "qb_complete";
    const held = new Map<number, LineHold[]>();
    for (const [lineId, f] of byLine) {
      const missing = lineHolds(approval, f, filled.get(lineId) ?? []).filter((hold) => !closed || (hold !== "BOARD" && hold !== "BOARD_APPROVAL"));
      if (missing.length > 0) held.set(lineId, missing);
    }
    out.set(expense.id, held);
  }
  return out;
}

/**
 * Locks the expense row for the rest of the transaction. Every path that reads sign-off facts
 * and then writes a seat, a reimbursee or a bucket takes it first, so those writes serialize.
 */
export async function lockExpense(tx: Tx, expenseId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM expenses WHERE id = ${expenseId} FOR UPDATE`;
}

/**
 * Takes a bucket's line hold: shared by every path that puts a line in the bucket, after that
 * path's expense locks; exclusive by the host while it makes the bucket a program bucket.
 */
export async function lockBucketLines(tx: Tx, bucketId: number, mode: "shared" | "exclusive" = "shared"): Promise<void> {
  if (mode === "shared") await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock_shared(hashtext('expense.bucket'), ${bucketId}::int)`;
  else await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext('expense.bucket'), ${bucketId}::int)`;
}

/** A step on a line, in the order of its signatures: the submitter seat, the approval, the Treasurer seat. */
export type ClearedStep = "SUBMITTER" | "APPROVAL" | "TREASURER";

/** Open states past owner approval; an expense in one returns to owner approval when an approval reopens. */
const PAST_OWNER_APPROVAL = new Set(["capital_review", "set_depreciation_cycle", "qb_pending", "qb_on_hold", "qb_error"]);

/** The capital steps, which never go back: a capital decision is final once its review opens. */
const CAPITAL_STEPS = new Set(["capital_review", "set_depreciation_cycle"]);

/** QuickBooks match states once the entry is (or is being) booked; nothing before it reopens then. */
const IN_QUICKBOOKS = new Set(["POSTING", "CREATED", "MATCHED"]);

/**
 * Clears what every step after owner approval decided, so each is done again in order: the
 * QuickBooks step's open holds and its unposted outbox row. Each clearing is audited. An expense
 * whose capital review has opened, or whose entry is already in QuickBooks, cannot go back.
 */
async function clearStepsAfterOwnerApproval(tx: Tx, actor: Actor, expenseId: string, state: string, reason: string): Promise<void> {
  const expense = (await tx.expense.findUnique({ where: { id: expenseId }, select: { qbMatchState: true, qbTxnId: true } }))!;
  if (IN_QUICKBOOKS.has(expense.qbMatchState) || expense.qbTxnId !== null) {
    throw new ServiceError(409, "The expense is already in QuickBooks; correct it there");
  }
  if (CAPITAL_STEPS.has(state) || (await tx.expenseLineItem.count({ where: { expenseId, isCapital: true } })) > 0) {
    throw new ServiceError(409, "The expense's capital review has opened; it cannot go back");
  }

  const holds = await tx.expenseHold.findMany({ where: { expenseId, status: ExpenseHoldStatus.PENDING }, orderBy: { id: "asc" } });
  await tx.expenseHold.deleteMany({ where: { id: { in: holds.map((h) => h.id) } } });
  for (const h of holds) {
    await writeAudit(tx, actor, { expenseId, action: "hold_cleared", lineItemId: h.lineItemId, valueBefore: h.reason, notes: reason });
  }

  const outbox = await tx.expenseEvent.deleteMany({ where: { expenseId } });
  if (outbox.count > 0) {
    // Finance's skip is final, so going back never makes the expense postable again.
    const qbMatchState = expense.qbMatchState === "SKIPPED" ? "SKIPPED" : "UNMATCHED";
    await tx.expense.update({ where: { id: expenseId }, data: { qbMatchState } });
    await writeAudit(tx, actor, { expenseId, action: "qb_outbox_cleared", fieldChanged: "qbMatchState", valueBefore: expense.qbMatchState, valueAfter: qbMatchState, notes: reason });
  }
  // Going back leaves any QuickBooks step it failed, with or without an outbox row.
  await tx.expense.update({ where: { id: expenseId }, data: { qbFirstFailedAt: null, qbLastError: null, qbFaultText: null, qbTransientFailures: 0 } });
}

/**
 * Clears `from` and every later step on the given lines (every line when `lineItemIds` is null):
 * deletes the seats, reopens an approved approval to pending, and clears those lines' catalog
 * snapshots, so each step is given again in order. Each cleared seat is audited as
 * `signoff_voided` and each reopened approval as `approval_cleared`, naming `reason`. An expense
 * past owner approval whose approval reopens returns to owner approval, and every step after it
 * is cleared too. A fully signed line is frozen: it keeps its approval and seats, audited as
 * `signoff_kept_frozen` naming the seats kept, unless the line's latest such row names the same seats.
 */
export async function clearFrom(
  tx: Tx,
  actor: Actor,
  expenseId: string,
  lineItemIds: number[] | null,
  from: ClearedStep,
  reason: string,
): Promise<void> {
  const expense = (await tx.expense.findUnique({ where: { id: expenseId } }))!;
  const facts = await signoffFactsByLine(tx, expense, { readOnly: true });
  const filled = await filledSeatsByLine(tx, expenseId);
  const targets = lineItemIds ?? [...facts.keys()];
  const frozen = targets.filter((id) => facts.has(id) && missingSeats(facts.get(id)!, filled.get(id) ?? []).length === 0);
  const logged = await tx.expenseAuditLog.findMany({ where: { expenseId, action: "signoff_kept_frozen", lineItemId: { in: frozen } }, orderBy: { id: "desc" }, select: { lineItemId: true, valueBefore: true } });
  for (const lineItemId of frozen) {
    const kept = (filled.get(lineItemId) ?? []).map((f) => f.seat).sort().join(",");
    if (logged.find((r) => r.lineItemId === lineItemId)?.valueBefore === kept) continue;
    await writeAudit(tx, actor, { expenseId, action: "signoff_kept_frozen", lineItemId, fieldChanged: "seat", valueBefore: kept, valueAfter: kept, notes: `the line is fully signed; not cleared: ${reason}` });
  }
  const lines = { lineItemId: { in: targets.filter((id) => !frozen.includes(id)) } };
  const seats: Seat[] = from === "SUBMITTER" ? ["SUBMITTER", "TREASURER", "BOARD"] : ["TREASURER", "BOARD"];
  const voided = await tx.expenseLineSignoff.findMany({ where: { expenseId, seat: { in: seats }, ...lines }, orderBy: { id: "asc" } });
  const reopened = from === "TREASURER" ? [] : await tx.lineItemOwnerApproval.findMany({ where: { expenseId, status: LineItemOwnerApprovalStatus.approved, ...lines }, orderBy: { id: "asc" } });
  if (voided.length === 0 && reopened.length === 0) return;

  await tx.expenseLineSignoff.deleteMany({ where: { id: { in: voided.map((v) => v.id) } } });
  await tx.lineItemOwnerApproval.updateMany({
    where: { id: { in: reopened.map((a) => a.id) } },
    data: { status: LineItemOwnerApprovalStatus.pending, decidedAt: null, decidedByUserId: null, decidedByHousehold: [], notes: null },
  });
  await tx.expenseLineItem.updateMany({
    where: { id: { in: [...new Set([...voided, ...reopened].map((v) => v.lineItemId))] } },
    data: { signedGtin13: null, signedCategory: null, signedSubcategory: null },
  });
  for (const a of reopened) {
    await writeAudit(tx, actor, {
      expenseId,
      action: "approval_cleared",
      lineItemId: a.lineItemId,
      fieldChanged: "status",
      valueBefore: "approved",
      valueAfter: LineItemOwnerApprovalStatus.pending,
      notes: `approver ${a.decidedByUserId ?? "none"}: ${reason}`,
    });
  }
  for (const v of voided) {
    await writeAudit(tx, actor, {
      expenseId,
      action: "signoff_voided",
      lineItemId: v.lineItemId,
      fieldChanged: "seat",
      valueBefore: v.seat,
      notes: `signer ${v.signerUserId}: ${reason}`,
    });
  }

  const { stage: state } = expense;
  if (reopened.length > 0 && PAST_OWNER_APPROVAL.has(state)) {
    await clearStepsAfterOwnerApproval(tx, actor, expenseId, state, reason);
    await advanceWorkflowInTx(tx, { expenseId, orgId: expense.orgId, currentState: state, event: "reopenApproval", actor, action: "state_transition", auditNotes: reason });
  }
}
