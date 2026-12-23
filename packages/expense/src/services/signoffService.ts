// Sign-off seats on reimbursement and card-charge lines (Financial Policy Arts. IX and XII), signed in order around the
// line's approval. The signer is always the principal; a line with an unfilled seat holds its
// expense out of the QB outbox.
import { LineItemOwnerApprovalStatus } from "../generated/prisma/enums";
import type { Expense, Prisma } from "../generated/prisma/client";
import { db, isUniqueConstraintError, type Db, type Tx } from "../db";
import type { ExpenseState } from "../db/schema";
import type { ExpensePrincipal, SetReimbursee, SignoffDirectory } from "../contract";
import { assertOrg, getExpenseRuntime, getOrgId } from "../runtime";
import { actorOf } from "../lib/caller";
import { writeAudit } from "../lib/audit";
import { checkApprovalAutoTransition, deriveSystemApprovals, drainExpense } from "../lib/financial-flow";
import { SYSTEM_ACTOR } from "../lib/system-actor";
import { clearFrom, householdAtSigning, isConflicted, filledSeatsByLine, lineHolds, lockBucketLines, lockExpense, signoffFactsByLine, signoffFactsForExpense, signoffFactsForExpenses, unsignedLines } from "../lib/signoff-facts";
import { APPROVABLE_STATUSES, CLOSED_STATES, approvesAsStandIn, blockedSeats, boardAuthorizationRefusal, missingSeats, reimburseeUnknown, signoffRefusal, type FilledSeat, type Seat, type SignoffFacts } from "../lib/signoff";
import { approvalWaitsOnBoard, lineActions, mayRecordBoardAuthorization, signatureTab, type LineActionsInput } from "../lib/line-actions";
import { lookupCatalogInfo, saveCatalogSnapshots } from "../lib/expense-qb-processor";
import { logError } from "../lib/logger";
import { SIGNOFF_BADGE_EXPENSE_CAP } from "./badgeCounts";
import { voidSubmitterConfirmation } from "./submitterSeatService";
import { isServiceError, ServiceError } from "@checkin/component-kit";
import { SAME_NAME_CODE, sameNameMessage } from "@checkin/component-kit/sameName";

type Actor = ReturnType<typeof actorOf>;
type SignedLine = { lineItemId: number; seat: Seat; facts: SignoffFacts; filled: FilledSeat[] };

/**
 * How many open lines in the bucket wait on a Board signature because of the bucket they are in:
 * non-Everyday card charges with no Board authorization and no Board seat signed. The host refuses
 * to make an org-level bucket a program bucket while any is open, since that removes the seat.
 */
export async function linesAwaitingBoardSeat(bucketId: number, client: Db = db): Promise<number> {
  const expenses = await client.expense.findMany({
    where: {
      orgId: await getOrgId(),
      backfill: false,
      needsReimbursement: false,
      stage: { notIn: [...CLOSED_STATES] },
      OR: [{ everydayWithinLimits: false }, { everydayWithinLimits: null }],
      approvals: { some: { budgetOwnerId: bucketId } },
    },
  });
  const facts = await signoffFactsForExpenses(client, expenses, { readOnly: true });
  let count = 0;
  for (const { byLine, filled, approvals } of facts.values()) {
    for (const [lineId, line] of byLine) {
      const signed = (filled.get(lineId) ?? []).some((f) => f.seat === "BOARD");
      if (approvals.get(lineId)?.budgetOwnerId === bucketId && line.boardSeat && !signed) count++;
    }
  }
  return count;
}

/** Open card-charge expenses with a line in the bucket, by id. */
async function openCardChargesIn(client: Db, bucketId: number): Promise<string[]> {
  const rows = await client.expense.findMany({
    where: { orgId: await getOrgId(), backfill: false, needsReimbursement: false, stage: { notIn: [...CLOSED_STATES] }, approvals: { some: { budgetOwnerId: bucketId } } },
    select: { id: true },
    orderBy: { id: "asc" },
  });
  return rows.map((r) => r.id);
}

/**
 * Runs `change`, the host's commit of the bucket's org-level flag as `orgLevel`, holding the bucket
 * against new lines. `awaiting` counts its lines that wait on a Board seat, as they stood before the
 * change. The system's approvals on its open card charges are derived again for the new flag first;
 * a refusal by `change` rolls them back. Lock order: the expense rows, sorted, then the bucket's line
 * hold, as every path that puts a line in a bucket takes them.
 */
export async function holdBucketLines<T>(bucketId: number, orgLevel: boolean, change: (awaiting: () => Promise<number>) => Promise<T>): Promise<T> {
  const { result, expenseIds } = await db.$transaction(async (tx) => {
    const expenseIds = await openCardChargesIn(tx, bucketId);
    for (const id of expenseIds) await lockExpense(tx, id);
    await lockBucketLines(tx, bucketId, "exclusive");
    if ((await openCardChargesIn(tx, bucketId)).some((id) => !expenseIds.includes(id))) {
      throw new ServiceError(409, "A line entered this bucket while it was changing; try again");
    }
    const awaiting = await linesAwaitingBoardSeat(bucketId, tx);
    for (const id of expenseIds) {
      await deriveSystemApprovals(tx, SYSTEM_ACTOR, id, { bucketId, orgLevel }).catch((err: unknown) => {
        if (isServiceError(err)) throw new ServiceError(err.status, `Expense ${id}: ${err.message}`);
        throw err;
      });
    }
    return { result: await change(async () => awaiting), expenseIds };
  }, { timeout: 15_000 });
  for (const id of expenseIds) await checkApprovalAutoTransition(id, SYSTEM_ACTOR);
  return result;
}

/** Refuses an expense that takes no sign-off now. */
function requireSignable(expense: { backfill: boolean; stage: ExpenseState; needsReimbursement: boolean; reimburseePersonId: number | null }): void {
  if (expense.backfill) throw new ServiceError(400, "A backfilled expense is already booked; it takes no sign-off");
  if (CLOSED_STATES.has(expense.stage)) throw new ServiceError(400, `Expense is ${expense.stage}`);
  if (reimburseeUnknown(expense)) throw new ServiceError(409, "The reimbursee is unknown; FINANCE sets it before anyone signs");
}

/** Checks and records one seat, inside a transaction holding the expense lock. */
async function signLocked(tx: Tx, actor: Actor, expense: Expense, lineItemId: number, seat: Seat): Promise<SignedLine> {
  const facts = (await signoffFactsByLine(tx, expense)).get(lineItemId)!;
  const filled = (await filledSeatsByLine(tx, expense.id)).get(lineItemId) ?? [];
  const refusal = signoffRefusal(facts, filled, seat, actor.userId);
  if (refusal) throw new ServiceError(403, refusal);
  await tx.expenseLineSignoff.create({
    data: { expenseId: expense.id, lineItemId, seat, signerUserId: actor.userId, signerUsername: actor.username, signerHousehold: await householdAtSigning(actor.userId) },
  });
  await writeAudit(tx, actor, { expenseId: expense.id, action: "signoff", lineItemId, fieldChanged: "seat", valueAfter: seat });
  return { lineItemId, seat, facts, filled };
}

/** The seat or the signer was taken by a concurrent sign-off. */
function seatTaken(err: unknown): never {
  if (isUniqueConstraintError(err)) throw new ServiceError(409, "Seat already filled or signer already seated");
  throw err;
}

/** After the seats commit: the catalog snapshot of each fully signed line, and the drain once every line is signed. */
async function afterSigning(actor: Actor, expense: Expense, signed: SignedLine[]): Promise<void> {
  for (const { lineItemId, seat, facts, filled } of signed) {
    if (missingSeats(facts, [...filled, { seat, signerUserId: actor.userId }]).length === 0) await snapshotCatalog(lineItemId, expense.vendorName ?? "", expense.id);
  }
  if (expense.stage === "qb_pending" && (await unsignedLines(db, expense)).size === 0) {
    await drainExpense(expense.orgId, expense.id);
  }
}

export async function signLine(principal: ExpensePrincipal, lineItemId: number, seat: Seat): Promise<void> {
  const actor = actorOf(principal);
  const line = await db.expenseLineItem.findFirst({
    where: { id: lineItemId, expense: { orgId: await getOrgId() } },
    select: { expenseId: true },
  });
  if (!line) throw new ServiceError(404, "Line item not found");
  // The person reimbursed signs the submitter seat only by confirming the receipt.
  if (seat === "SUBMITTER") throw new ServiceError(403, "Confirm the receipt to sign this seat");

  // Facts are read under the expense row lock, so a reimbursee or bucket change cannot commit
  // between the eligibility check and the insert.
  const { expense, signed } = await db
    .$transaction(async (tx) => {
      await lockExpense(tx, line.expenseId);
      const expense = (await tx.expense.findUnique({ where: { id: line.expenseId } }))!;
      requireSignable(expense);
      return { expense, signed: await signLocked(tx, actor, expense, lineItemId, seat) };
    })
    .catch(seatTaken);
  await afterSigning(actor, expense, [signed]);
}

/**
 * Sign all as Treasurer: signs the Treasurer seat on every listed line of the expense under one
 * expense lock, each through the same checks as a single signature, or none of them. A refusal
 * names the line by its number.
 */
export async function signLines(principal: ExpensePrincipal, expenseId: string, lineItemIds: number[]): Promise<void> {
  const actor = actorOf(principal);
  const ids = [...new Set(lineItemIds)];
  if (ids.length === 0) throw new ServiceError(400, "Name at least one line to sign");

  const { expense, signed } = await db
    .$transaction(async (tx) => {
      await lockExpense(tx, expenseId);
      const expense = await tx.expense.findFirst({ where: { id: expenseId, orgId: await getOrgId() } });
      if (!expense) throw new ServiceError(404, "Expense not found");
      requireSignable(expense);
      const lines = await tx.expenseLineItem.findMany({ where: { expenseId, id: { in: ids } }, select: { id: true, lineNumber: true }, orderBy: { lineNumber: "asc" } });
      if (lines.length !== ids.length) throw new ServiceError(404, "Line item not found");
      const signed: SignedLine[] = [];
      for (const line of lines) {
        try {
          signed.push(await signLocked(tx, actor, expense, line.id, "TREASURER"));
        } catch (err) {
          if (isServiceError(err)) throw new ServiceError(err.status, `Line ${line.lineNumber}: ${err.message}`);
          throw err;
        }
      }
      return { expense, signed };
    })
    .catch(seatTaken);
  await afterSigning(actor, expense, signed);
}

/**
 * Fixes a fully signed line's catalog inputs to its QuickBooks account. A catalog miss or
 * failure leaves it unset, and the first successful lookup at posting takes it instead.
 */
async function snapshotCatalog(lineItemId: number, vendorName: string, expenseId: string): Promise<void> {
  try {
    const line = (await db.expenseLineItem.findUnique({ where: { id: lineItemId } }))!;
    await saveCatalogSnapshots((await lookupCatalogInfo([line], vendorName)).info);
  } catch (err) {
    logError("catalog_snapshot_failed", { expenseId, lineItemId }, err);
  }
}

const REIMBURSEE_KNOWN = "The reimbursee is already set and cannot be changed";

/** At most this many people answer one reimbursee search. */
const REIMBURSEE_SEARCH_LIMIT = 20;

type Adults = Array<{ personId: number; name: string }>;

const ownHouseholdOf = async (dir: SignoffDirectory, userId: number) => new Set([userId, ...(await dir.householdOf([userId]))]);

/** The adults `find` answers, less everyone `setReimbursee` would refuse FINANCE for a conflict; `find` is told how many that can be. */
async function nameableAdults(orgId: string, expenseId: string, principal: ExpensePrincipal, find: (dir: SignoffDirectory, refused: number) => Promise<Adults>): Promise<Adults> {
  await assertOrg(orgId);
  const actor = actorOf(principal);
  if (!principal.isFinance) throw new ServiceError(403, "Only FINANCE sets the reimbursee");
  const expense = await db.expense.findFirst({ where: { id: expenseId, orgId }, select: { submitterId: true } });
  if (!expense) throw new ServiceError(404, "Expense not found");
  if (await isConflicted({ submitterId: expense.submitterId, reimburseePersonId: null }, actor.userId)) return [];
  const dir = getExpenseRuntime().signoff;
  const ownHousehold = await ownHouseholdOf(dir, actor.userId);
  return (await find(dir, ownHousehold.size)).filter((p) => !ownHousehold.has(p.personId));
}

/** Live adults whose name contains `query`, for FINANCE to name as reimbursee. Under two characters matches nobody. */
export async function reimburseeOptions(orgId: string, expenseId: string, query: string, principal: ExpensePrincipal): Promise<Adults> {
  const text = query.trim();
  const found = await nameableAdults(orgId, expenseId, principal, async (dir, refused) => (text.length < 2 ? [] : dir.searchAdults(text, REIMBURSEE_SEARCH_LIMIT + refused)));
  return found.slice(0, REIMBURSEE_SEARCH_LIMIT);
}

/** Live adults whose whole name is `name`, for FINANCE to pick in place of adding a new person. */
export function reimburseesNamed(orgId: string, expenseId: string, name: string, principal: ExpensePrincipal): Promise<Adults> {
  return nameableAdults(orgId, expenseId, principal, async (dir) => (await dir.possibleAdultsNamed(name)).filter((p) => p.isAdult).map((p) => ({ personId: p.personId, name: p.name })));
}

/**
 * Names a live adult as the one owed a reimbursement whose reimbursee is unknown, or adds a
 * non-member adult by name and names them. A new person whose name someone on file
 * has, unless that is a known child, is refused until FINANCE acknowledges it. A confirmation already given is cleared with every
 * step after it, so the named person confirms; otherwise any seat signed while the payee was
 * unknown is signed again. A known reimbursee is never changed.
 */
export const setReimbursee: SetReimbursee = async (orgId, expenseId, choice, principal) => {
  await assertOrg(orgId);
  const actor = actorOf(principal);
  if (!principal.isFinance) throw new ServiceError(403, "Only FINANCE sets the reimbursee");
  if ("personId" in choice && (!Number.isInteger(choice.personId) || choice.personId <= 0)) {
    throw new ServiceError(400, "personId must be a positive integer");
  }
  if ("newPerson" in choice && !choice.newPerson.name.trim()) throw new ServiceError(400, "The new person needs a name");

  const expense = await db.expense.findFirst({ where: { id: expenseId, orgId } });
  if (!expense) throw new ServiceError(404, "Expense not found");
  if (!expense.needsReimbursement) throw new ServiceError(400, "Expense is not a reimbursement");
  if (expense.backfill) throw new ServiceError(400, "A backfilled expense is already booked; it takes no reimbursee");
  if (CLOSED_STATES.has(expense.stage)) throw new ServiceError(400, `Expense is ${expense.stage}`);
  if (!reimburseeUnknown(expense)) throw new ServiceError(409, REIMBURSEE_KNOWN);
  const dir = getExpenseRuntime().signoff;
  const conflicted = "You cannot name the reimbursee on an expense that you or your household submitted or would be reimbursed for";
  // A new person's household holds only them, so only the submitter's side can conflict; checked before anyone is added.
  if ("newPerson" in choice && await isConflicted({ submitterId: expense.submitterId, reimburseePersonId: null }, actor.userId)) {
    throw new ServiceError(403, conflicted);
  }
  if ("newPerson" in choice && !choice.newPerson.acknowledgeSameName) {
    const matches = await dir.possibleAdultsNamed(choice.newPerson.name);
    if (matches.length > 0) {
      const ownHousehold = await ownHouseholdOf(dir, actor.userId);
      const others = matches.filter((p) => !ownHousehold.has(p.personId));
      throw new ServiceError(409, sameNameMessage(choice.newPerson.name.trim(), {
        canPick: others.some((p) => p.isAdult),
        ageMissing: others.some((p) => !p.isAdult),
        household: others.length < matches.length ? `A person with this name is you or in your household. ${conflicted}, so someone else in finance has to name them.` : undefined,
      }), SAME_NAME_CODE);
    }
  }
  const personId = "personId" in choice ? choice.personId : await dir.addNonMemberAdult(choice.newPerson.name.trim(), actor.userId);
  if (!(await dir.personExists(personId))) throw new ServiceError(404, "Person not found");
  if (!(await dir.isAdult(personId))) throw new ServiceError(400, "Only an adult can be named as reimbursee");
  if (await isConflicted({ submitterId: expense.submitterId, reimburseePersonId: personId }, actor.userId)) {
    throw new ServiceError(403, conflicted);
  }

  const state = await db.$transaction(async (tx) => {
    await lockExpense(tx, expenseId);
    const current = (await tx.expense.findUnique({ where: { id: expenseId } }))!;
    if (CLOSED_STATES.has(current.stage)) throw new ServiceError(400, `Expense is ${current.stage}`);
    if (!reimburseeUnknown(current)) throw new ServiceError(409, REIMBURSEE_KNOWN);
    // reimbursementFor stays as the receipt's free-text payee; reimburseePersonId is authoritative.
    await tx.expense.update({ where: { id: expenseId }, data: { reimburseePersonId: personId } });
    await writeAudit(tx, actor, {
      expenseId,
      action: "reimbursee_set",
      fieldChanged: "reimburseePersonId",
      valueBefore: null,
      valueAfter: String(personId),
    });
    // Naming the payee changes who is paid: a confirmation already given is given again, and so is every step after it.
    if (await tx.expenseLineSignoff.count({ where: { expenseId, seat: "SUBMITTER" } })) {
      await voidSubmitterConfirmation(tx, actor, expenseId, ["reimbursee"]);
    } else {
      await clearFrom(tx, actor, expenseId, null, "TREASURER", "the reimbursee was set");
    }
    return current.stage;
  });

  if (state === "qb_pending") await drainExpense(orgId, expenseId);
  if (state === "owner_approval") await checkApprovalAutoTransition(expenseId, actor);
};

/** The expense, locked and open to change, or the refusal. */
async function openExpense(tx: Tx, expenseId: string) {
  await lockExpense(tx, expenseId);
  const expense = await tx.expense.findFirst({ where: { id: expenseId, orgId: await getOrgId() } });
  if (!expense) throw new ServiceError(404, "Expense not found");
  if (expense.backfill) throw new ServiceError(400, "A backfilled expense is already booked");
  if (CLOSED_STATES.has(expense.stage)) throw new ServiceError(400, `Expense is ${expense.stage}`);
  return expense;
}

/**
 * Records what the Board authorized: its own decision, or the approved program-budget line that
 * covers the purchase. It stands in for the Board seat on a card charge's org-level lines and
 * clears the hold of an expense that needs the Board's approval (needsBoardApproval); an expense needing neither
 * takes none. It is not an approval. The text is required, a conflicted caller is refused (a
 * FINANCE holder records it, else a Board member), and once recorded it is not changed. It closes
 * THRESHOLD_CROSSED, which asks the same question.
 */
export async function recordBoardAuthorization(principal: ExpensePrincipal, expenseId: string, authorization: string): Promise<void> {
  const actor = actorOf(principal);
  const text = authorization.trim();
  if (text === "") throw new ServiceError(400, "Say what the Board authorized");
  const state = await db.$transaction(async (tx) => {
    const expense = await openExpense(tx, expenseId);
    if (expense.boardAuthorization !== null) throw new ServiceError(409, "The Board authorization is already recorded");
    const { byLine, boardApprovalNeeded } = await signoffFactsForExpense(tx, expense);
    const facts = [...byLine.values()];
    if (!facts.some((f) => f.boardSeat) && !boardApprovalNeeded) {
      throw new ServiceError(400, "This expense takes no Board authorization: no line takes the Board seat and the expense doesn't need the Board's approval");
    }
    if (reimburseeUnknown(expense)) throw new ServiceError(409, "The reimbursee is unknown; FINANCE sets it before the Board authorization is recorded");
    const refusal = boardAuthorizationRefusal(facts, actor.userId);
    if (refusal) throw new ServiceError(403, refusal);
    await tx.expense.update({
      where: { id: expenseId },
      data: {
        boardAuthorization: text,
        boardAuthorizedByUserId: actor.userId,
        boardAuthorizedByUsername: actor.username,
        boardAuthorizedByHousehold: await householdAtSigning(actor.userId),
        boardAuthorizedAt: new Date(),
      },
    });
    await writeAudit(tx, actor, { expenseId, action: "board_authorization_recorded", fieldChanged: "boardAuthorization", valueAfter: text });
    return expense.stage;
  });
  if (state === "qb_pending") await drainExpense(await getOrgId(), expenseId);
}

/** Per line: the seats filled, what is still missing (seats, then the Board's approval), and the seats blocked (held until finance or the board acts). */
export async function signoffStatus(expenseId: string) {
  const expense = await db.expense.findFirst({ where: { id: expenseId, orgId: await getOrgId() } });
  if (!expense) throw new ServiceError(404, "Expense not found");
  const { byLine, filled, boardApprovalNeeded: approval } = await signoffFactsForExpense(db, expense);
  return [...byLine].map(([lineItemId, f]) => {
    const seats = filled.get(lineItemId) ?? [];
    return { lineItemId, filled: seats, missing: lineHolds(approval, f, seats), blocked: blockedSeats(f, seats) };
  });
}

/**
 * Sign-off status as the caller sees it: each line also carries the acts the caller may take there,
 * what it waits on otherwise, and whether the caller may record the expense's Board authorization.
 */
export async function signoffStatusFor(principal: ExpensePrincipal, expenseId: string) {
  const expense = await db.expense.findFirst({ where: { id: expenseId, orgId: await getOrgId() } });
  if (!expense) throw new ServiceError(404, "Expense not found");
  return (await callerLines(principal, expense)).map(({ facts: _facts, waitsOnBoard: _waitsOnBoard, ...status }) => status);
}

/** Each line of the expense as the caller sees it: its seats, holds, the caller's acts, its facts, and whether its approval waits on a Board member. */
export async function callerLines(principal: ExpensePrincipal, expense: Expense, readOnly = false) {
  return (await callerLinesFor(principal, [expense], readOnly)).get(expense.id)!;
}

/** callerLines for each of the expenses, their facts read together (signoffFactsForExpenses). */
export async function callerLinesFor(principal: ExpensePrincipal, expenses: Expense[], readOnly = false) {
  const state = await signoffFactsForExpenses(db, expenses, { readOnly });
  const caller = { id: actorOf(principal).userId, isFinance: principal.isFinance };
  return new Map(
    expenses.map((expense) => {
      const { byLine, filled, approvals, boardApprovalNeeded: approvalNeeded } = state.get(expense.id)!;
      const held = { state: expense.stage, backfill: expense.backfill, reimburseeUnknown: reimburseeUnknown(expense) };
      const mayRecord = mayRecordBoardAuthorization({
        callerId: caller.id,
        expense: { ...held, boardAuthorization: expense.boardAuthorization },
        factsByLine: [...byLine.values()],
        boardApprovalNeeded: approvalNeeded,
      });
      const lines = [...byLine].map(([lineItemId, f]) => {
        const seats = filled.get(lineItemId) ?? [];
        const holds = lineHolds(approvalNeeded, f, seats);
        const input: LineActionsInput = { caller, expense: held, approval: approvals.get(lineItemId) ?? null, facts: f, filled: seats, holds };
        const { actions, awaiting } = lineActions(input);
        return { lineItemId, filled: seats, missing: holds, blocked: blockedSeats(f, seats), actions, awaiting, mayRecordBoardAuthorization: mayRecord, facts: f, waitsOnBoard: approvalWaitsOnBoard(input) };
      });
      return [expense.id, lines] as const;
    }),
  );
}

/** One expense's lines waiting for a signature the caller may give, by Finance review tab. */
export interface SignaturesWaiting {
  expense: Expense;
  toSign: number[];
  board: number[];
}

/**
 * The lines whose main act for this caller is a Treasurer or Board signature, from the line-actions
 * function: a line is listed only once the steps before its signature are done, and a Board
 * stand-in only where no one else can act. Lists at most SIGNOFF_BADGE_EXPENSE_CAP open expenses
 * (newest first), as the sign-off badges do; an expense with nothing for the caller is left out.
 * Candidates have an approved line missing a Treasurer or Board seat; whether a line takes the
 * Board seat needs the facts, so candidates are read a page at a time until the cap is met or
 * none are left: a long run of candidates with nothing for the caller is read in full.
 */
export async function signaturesWaiting(principal: ExpensePrincipal): Promise<SignaturesWaiting[]> {
  if (!principal.isFinance && !principal.isBoard) return [];
  const me = actorOf(principal).userId;
  const unsigned = (seat: Seat) => ({ lineItem: { signoffs: { none: { seat } } } });
  const where: Prisma.ExpenseWhereInput = {
    orgId: await getOrgId(),
    backfill: false,
    stage: { notIn: [...CLOSED_STATES] },
    NOT: { needsReimbursement: true, reimburseePersonId: null },
    approvals: { some: { status: LineItemOwnerApprovalStatus.approved, OR: [unsigned("TREASURER"), unsigned("BOARD")] } },
  };
  const out: SignaturesWaiting[] = [];
  let after: Prisma.ExpenseWhereInput = {};
  while (out.length < SIGNOFF_BADGE_EXPENSE_CAP) {
    const expenses = await db.expense.findMany({ where: { AND: [where, after] }, orderBy: [{ submittedAt: "desc" }, { id: "asc" }], take: SIGNOFF_BADGE_EXPENSE_CAP });
    const linesOf = await callerLinesFor(principal, expenses, true);
    for (const expense of expenses) {
      const row: SignaturesWaiting = { expense, toSign: [], board: [] };
      for (const line of linesOf.get(expense.id)!) {
        const main = line.actions.find((a) => a.primary);
        const tab = main ? signatureTab(line.facts, main, me) : null;
        if (tab) row[tab].push(line.lineItemId);
      }
      if (row.toSign.length + row.board.length > 0 && out.length < SIGNOFF_BADGE_EXPENSE_CAP) out.push(row);
    }
    if (expenses.length < SIGNOFF_BADGE_EXPENSE_CAP) break;
    // Keyset paging: an expense submitted or closed between reads shifts no row into or out of the next page.
    const last = expenses[expenses.length - 1];
    after = { OR: [{ submittedAt: { lt: last.submittedAt } }, { submittedAt: last.submittedAt, id: { gt: last.id } }] };
  }
  return out;
}

/** One expense's lines whose approval waits on a Board member: the ones the caller may give, and the ones they are conflicted on. */
export interface BoardApprovalsWaiting {
  expense: Expense;
  give: number[];
  conflicted: number[];
}

/**
 * For a Board member, the lines whose approval only a Board member can give: an org-level line, or
 * one no bucket approver may approve. `give` holds the lines whose main act for the caller is that
 * approval; `conflicted` the ones the caller may not decide because the expense is theirs or their
 * household's, so another Board member must. Reads every open expense in the approval step, as the
 * finance queue reads its other reasons.
 */
export async function boardApprovalsWaiting(principal: ExpensePrincipal): Promise<BoardApprovalsWaiting[]> {
  if (!principal.isBoard) return [];
  const me = actorOf(principal).userId;
  const expenses = await db.expense.findMany({
    where: {
      orgId: await getOrgId(),
      backfill: false,
      stage: "owner_approval",
      NOT: { needsReimbursement: true, reimburseePersonId: null },
      approvals: { some: { status: { in: [...APPROVABLE_STATUSES] } } },
    },
    orderBy: { submittedAt: "desc" },
  });
  const linesOf = await callerLinesFor(principal, expenses, true);
  const out: BoardApprovalsWaiting[] = [];
  for (const expense of expenses) {
    const row: BoardApprovalsWaiting = { expense, give: [], conflicted: [] };
    for (const line of linesOf.get(expense.id)!) {
      if (line.actions.some((a) => a.act === "approve" && a.primary) && approvesAsStandIn(line.facts, me)) row.give.push(line.lineItemId);
      else if (line.waitsOnBoard && line.facts.conflicted.includes(me)) row.conflicted.push(line.lineItemId);
    }
    if (row.give.length + row.conflicted.length > 0) out.push(row);
  }
  return out;
}
