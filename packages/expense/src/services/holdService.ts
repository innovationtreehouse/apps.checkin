// Account-mapping holds (NO_MATCH / MULTIPLE_MATCHES / NO_PART_NUMBER / NON_INVENTORY): FINANCE sets a held
// line's account by hand, or fixes a rule, and resubmits. The same resubmit retries a failed preparation or
// QuickBooks post, and books an UNBOOKED one (finance's "book it").
import { ExpenseHoldStatus } from "../generated/prisma/enums";
import { db } from "../db";
import type { ExpensePrincipal } from "../contract";
import { getOrgId } from "../runtime";
import { checkAndProcessExpense, retryQbPost } from "../lib/expense-qb-processor";
import { POSTING, bookExpenseToQb, type PostOutcome } from "../lib/expense-qb-poster";
import { lockExpense } from "../lib/signoff-facts";
import { bookableTypes, refuseWrongType } from "../lib/account-types";
import { writeAudit } from "../lib/audit";
import { actorOf } from "../lib/caller";
import { FAILED_AGAIN } from "../lib/retry";
import type { Actor } from "../lib/workflow-engine";
import { requireFinance } from "./approvalService";
import { ServiceError } from "@checkin/component-kit";

/** Once the entry is (or is being) booked, a line's account is corrected in QuickBooks, not here. */
export const IN_QUICKBOOKS = new Set([POSTING, "CREATED", "MATCHED"]);
/** Past mapping and waiting on finance: a line's account may be fixed here without a hold. */
export const WAITING_ON_FINANCE = new Set(["POST_FAILED", "NEEDS_FINANCE", "UNBOOKED", "AMBIGUOUS"]);

export async function setHeldLineAccount(
  principal: ExpensePrincipal,
  expenseId: string,
  lineItemId: number,
  qbAccount: string,
): Promise<void> {
  requireFinance(principal);
  const li = await db.expenseLineItem.findFirst({
    where: { id: lineItemId, expenseId, expense: { orgId: await getOrgId() } },
    select: { id: true, manualQbAccount: true, isCapital: true },
  });
  if (!li) throw new ServiceError(404, "Line item not found");
  await refuseWrongType(qbAccount, bookableTypes(li.isCapital), li.isCapital ? "A capital line's account" : "A line's account");
  await db.$transaction(async (tx) => {
    await lockExpense(tx, expenseId);
    const { qbMatchState } = await tx.expense.findUniqueOrThrow({ where: { id: expenseId }, select: { qbMatchState: true } });
    if (IN_QUICKBOOKS.has(qbMatchState)) throw new ServiceError(409, "already posted to QuickBooks; correct it there");
    // An account set by hand wins over every rule, so it goes only on a held line or an expense finance must fix.
    if (!WAITING_ON_FINANCE.has(qbMatchState) && !(await tx.expenseHold.findFirst({ where: { expenseId, lineItemId, status: ExpenseHoldStatus.PENDING }, select: { id: true } }))) {
      throw new ServiceError(409, "This line isn't held for an account; fix the account rule instead");
    }
    const { resolvedQbAccount } = await tx.expenseLineItem.findUniqueOrThrow({ where: { id: lineItemId }, select: { resolvedQbAccount: true } });
    // The poster reads resolvedQbAccount, and nothing refreshes it on every path after the processing commit.
    await tx.expenseLineItem.update({
      where: { id: lineItemId },
      data: { manualQbAccount: qbAccount, ...(resolvedQbAccount ? { resolvedQbAccount: qbAccount } : {}) },
    });
    await writeAudit(tx, actorOf(principal), {
      expenseId,
      action: "hold_account_set",
      lineItemId,
      fieldChanged: "manualQbAccount",
      valueBefore: li.manualQbAccount,
      valueAfter: qbAccount,
    });
  });
}

/** Where a retry that did not reach the books leaves the expense, in finance's words. */
const RETRY_REFUSALS: Record<Exclude<PostOutcome, "posted" | "matched"> | "unbound", [number, string]> = {
  unbound: [503, "QuickBooks isn't connected, so nothing was sent"],
  failed: [503, "Not posted: the post failed again; see its QuickBooks reasons, then retry"],
  throttled: [503, "Not posted: QuickBooks asked the app to slow down; the next run posts it, or retry in a minute"],
  waiting: [409, "Not posted yet: a sign-off is missing, the daily limit is reached, or a post is in flight; it is retried automatically"],
  queued: [409, "Not posted: the expense waits for finance to match, link or book it in QuickBooks review"],
  not_sent: [409, "Not posted: the test-data rule keeps this expense out of this QuickBooks company"],
  needs_finance: [409, "Not posted: the expense still needs finance; see its QuickBooks reasons"],
  no_class: [409, "Not posted: a line's budget has no QuickBooks Class; it is retried once one is set"],
  unpostable: [409, "Not posted: the expense's own data can't make a QuickBooks entry; see its QuickBooks reasons"],
};

/** The refusal for a retry's outcome, or null when the expense reached the books. */
export function retryRefusal(outcome: PostOutcome | "unbound"): ServiceError | null {
  if (outcome === "posted" || outcome === "matched") return null;
  const [status, message] = RETRY_REFUSALS[outcome];
  return new ServiceError(status, message);
}

export const NO_SINGLE_ACCOUNT = "A line no longer resolves to one QuickBooks account; fix the account mapping first";

/** Prepares the expense for QuickBooks for the person `by` who asked; one left in qb_error answers an error. */
export async function retryPreparation(orgId: string, expenseId: string, by: Actor): Promise<void> {
  await checkAndProcessExpense(orgId, expenseId, by);
  if (await db.expense.findFirst({ where: { id: expenseId, orgId, state: "qb_error" }, select: { id: true } })) throw new ServiceError(409, FAILED_AGAIN);
}

export async function resubmitHeldExpense(principal: ExpensePrincipal, expenseId: string): Promise<void> {
  requireFinance(principal);
  const orgId = await getOrgId();
  const expense = await db.expense.findFirst({ where: { id: expenseId, orgId }, select: { id: true, qbMatchState: true } });
  if (!expense) throw new ServiceError(404, "Expense not found");
  // Processing runs as the system actor across its own transactions; the audit row records who asked.
  if (expense.qbMatchState === "UNBOOKED") return bookExpenseToQb(orgId, expenseId, actorOf(principal));
  if (expense.qbMatchState === "POST_FAILED" || expense.qbMatchState === "NEEDS_FINANCE") {
    const outcome = await retryQbPost(orgId, expenseId, actorOf(principal));
    if (outcome === false) throw new ServiceError(409, NO_SINGLE_ACCOUNT);
    const refusal = retryRefusal(outcome);
    if (refusal) throw refusal;
    return;
  }
  await writeAudit(db, actorOf(principal), { expenseId, action: "hold_resubmitted" });
  await retryPreparation(orgId, expenseId, actorOf(principal));
}
