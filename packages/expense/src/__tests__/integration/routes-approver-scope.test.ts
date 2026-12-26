/**
 * Handler-side bucket filtering on the approver routes. The registry admits any
 * bucket approver to these routes; the factories must then confine each caller to the buckets
 * they approve. One case per approver route: an admitted caller who approves no bucket of the
 * expense reads zero rows, and an expense in another bucket answers 404.
 */
import { beforeEach, expect, it } from "vitest";
import { qbKey } from "@checkin/quickbooks";
import { describeDb } from "../helpers/db";
import { bindPorts, directory, principal, seedApproval, seedExpense, seedLineItem, seedSubmitterSeat, ORG } from "../helpers/seed";
import { db } from "../../db";
import { expenses } from "../../routes";
import { SIGNOFF_BADGE_EXPENSE_CAP, signoffsAwaitingCount } from "../../services/badgeCounts";
import { financeQueueActionable, financeQueueCounts } from "../../services/financeQueueService";
import type { ExpensePrincipal, ExpenseRouteHandler } from "../../contract";

const OWN_BUCKET = 100;
const OTHER_BUCKET = 200;
const APPROVER = 2;
// Approves OTHER_BUCKET only: admitted by the expense-approver gate, but no approver of OWN_BUCKET.
const OUTSIDER = 5;

let expenseId: string;
let lineItemId: number;
let approvalId: number;

let caller: ExpensePrincipal;

function as(personId: number) {
  caller = principal(personId);
  bindPorts({
    signoff: directory({ approvers: { [OWN_BUCKET]: [APPROVER], [OTHER_BUCKET]: [OUTSIDER] } }),
  });
}

function call(route: ExpenseRouteHandler, path: string, params: Record<string, string> = {}, body?: unknown) {
  const req = new Request(`http://test/api/expense${path}`, body === undefined ? {} : { method: "POST", body: JSON.stringify(body) });
  return route({ req, params, principal: caller });
}

const ids = () => ({ id: expenseId, approvalId: String(approvalId), lineItemId: String(lineItemId) });

describeDb("approver routes filter to the caller's buckets", () => {
  beforeEach(async () => {
    expenseId = await seedExpense({ state: "owner_approval", submitterId: 1 });
    lineItemId = await seedLineItem(expenseId);
    approvalId = await seedApproval(expenseId, lineItemId, { budgetOwnerId: OWN_BUCKET });
  });

  it("control: the bucket's approver reads the expense", async () => {
    as(APPROVER);
    expect(await call(expenses.list, "/expenses")).toMatchObject({ Expense: [{ id: expenseId }] });
  });

  it("the bucket's approver is never read why the outcome email is stuck", async () => {
    await db.expenseOutcomeNotice.create({
      data: { orgId: ORG, expenseId, event: "reimbursement_complete", firstFailedAt: new Date(), failureReason: "Not handed to the email outbox: outbox down" },
    });
    as(APPROVER);
    expect(await call(expenses.detail, `/expenses/${expenseId}`, ids())).toMatchObject({ Expense: { id: expenseId }, ExpenseOutcomeNoticeView: null });
  });

  it("the bucket's approver is never sent the QuickBooks entry the drift check expects; finance is", async () => {
    await db.expense.update({ where: { id: expenseId }, data: { qbMatchState: "CREATED", qbTxnId: "5000", qbTxnEntity: "Purchase", receiptDate: "2026-09-10" } });
    as(APPROVER);
    expect(await call(expenses.detail, `/expenses/${expenseId}`, ids())).toMatchObject({ Expense: { id: expenseId }, ExpenseExpectedQbEntry: null });
    caller = principal(3, { isFinance: true });
    expect(await call(expenses.detail, `/expenses/${expenseId}`, ids())).toMatchObject({ ExpenseExpectedQbEntry: { key: qbKey("expense", expenseId), txnDate: "2026-09-10" } });
  });

  it("the approver's owner-approval queue lists a line finance moved into their bucket", async () => {
    await db.lineItemOwnerApproval.update({ where: { id: approvalId }, data: { status: "finance_assigned" } });
    as(APPROVER);
    expect(await call(expenses.queue, "/queue?view=owner_approval")).toMatchObject({ Expense: [{ id: expenseId }] });
    as(OUTSIDER);
    expect(await call(expenses.queue, "/queue?view=owner_approval")).toEqual({ Expense: [], ExpenseWaitingOn: [] });
  });

  it("GET expenses: zero rows", async () => {
    as(OUTSIDER);
    expect(await call(expenses.list, "/expenses")).toEqual({ Expense: [], ExpenseWaitingOn: [] });
  });

  it("GET expenses/count: zero", async () => {
    as(OUTSIDER);
    expect(await call(expenses.count, "/expenses/count")).toEqual({ ExpenseListCount: { total: 0 } });
  });

  it("GET queue: zero rows", async () => {
    as(OUTSIDER);
    expect(await call(expenses.queue, "/queue?view=owner_approval")).toEqual({ Expense: [], ExpenseWaitingOn: [] });
  });

  it("GET counts: every count zero", async () => {
    as(OUTSIDER);
    const { ExpenseCounts } = (await call(expenses.counts, "/counts")) as { ExpenseCounts: Record<string, number> };
    expect(Object.values(ExpenseCounts).every((n) => n === 0)).toBe(true);
  });

  it("GET expenses/[id]: 404", async () => {
    as(OUTSIDER);
    await expect(call(expenses.detail, `/expenses/${expenseId}`, ids())).rejects.toMatchObject({ status: 404 });
  });

  it("GET expenses/[id]/line-item-approvals: 404", async () => {
    as(OUTSIDER);
    await expect(call(expenses.lineItemApprovals, "/x", ids())).rejects.toMatchObject({ status: 404 });
  });

  it("GET expenses/[id]/signoffs: 404", async () => {
    as(OUTSIDER);
    await expect(call(expenses.signoffs, "/x", ids())).rejects.toMatchObject({ status: 404 });
  });

  it("POST …/approve: 404", async () => {
    as(OUTSIDER);
    await expect(call(expenses.approve, "/x", ids(), {})).rejects.toMatchObject({ status: 404 });
  });

  it("POST …/approve-lines: 404", async () => {
    as(OUTSIDER);
    await expect(call(expenses.approveAll, "/x", ids(), { approvalIds: [approvalId] })).rejects.toMatchObject({ status: 404 });
  });

  it("POST …/approve-lines: the bucket's approver approves and gets the rows back", async () => {
    as(APPROVER);
    expect(await call(expenses.approveAll, "/x", ids(), { approvalIds: [approvalId] })).toMatchObject({
      LineItemOwnerApproval: [{ id: approvalId, status: "approved" }],
    });
  });

  it("POST …/raise-exception: 404", async () => {
    as(OUTSIDER);
    await expect(call(expenses.raise, "/x", ids(), { notes: "not mine" })).rejects.toMatchObject({ status: 404 });
  });

  it("POST …/line-items/[lineItemId]/signoffs: the same 404 whatever the expense's state", async () => {
    as(OUTSIDER);
    const other = await seedExpense({ state: "owner_approval" });
    await expect(call(expenses.sign, "/x", { ...ids(), id: other }, { seat: "TREASURER" })).rejects.toMatchObject({ status: 404 });
    await expect(call(expenses.sign, "/x", ids(), { seat: "TREASURER" })).rejects.toMatchObject({ status: 404, message: "Line item not found" });
    const closed = await seedExpense({ state: "rejected" });
    const closedLine = await seedLineItem(closed);
    await seedApproval(closed, closedLine, { budgetOwnerId: OWN_BUCKET });
    await expect(call(expenses.sign, "/x", { id: closed, lineItemId: String(closedLine) }, { seat: "SUBMITTER" })).rejects.toMatchObject({ status: 404, message: "Line item not found" });
  });

  it("POST …/line-items/[lineItemId]/signoffs: the submitter holds no seat this route signs, so it is the same 404", async () => {
    as(1);
    for (const seat of ["SUBMITTER", "TREASURER"]) {
      await expect(call(expenses.sign, "/x", ids(), { seat })).rejects.toMatchObject({ status: 404, message: "Line item not found" });
    }
  });

  it("POST …/line-items/[lineItemId]/signoffs: no program-approver seat to sign", async () => {
    as(APPROVER);
    await expect(call(expenses.sign, "/x", ids(), { seat: "PROGRAM_APPROVER" })).rejects.toMatchObject({ status: 400 });
  });
});

describeDb("finance and the Board read every expense", () => {
  it.each([
    ["finance", principal(3, { isFinance: true })],
    ["a Board member", principal(6, { isBoard: true })],
  ])("%s, who has no part in them", async (_who, viewer) => {
    as(APPROVER);
    const inBucket = await seedExpense({ state: "owner_approval", submitterId: 1 });
    await seedApproval(inBucket, await seedLineItem(inBucket), { budgetOwnerId: OWN_BUCKET });
    const reimbursement = await seedExpense({ state: "qb_pending", submitterId: 1, needsReimbursement: true, reimburseePersonId: 4 });
    const lineItem = await seedLineItem(reimbursement);
    await seedSubmitterSeat(lineItem, 4);

    caller = viewer;
    const { Expense: listed } = (await call(expenses.list, "/expenses")) as { Expense: { id: string; submitterId: number }[] };
    expect(listed.map(({ id, submitterId }) => ({ id, submitterId })).sort((a, b) => a.id.localeCompare(b.id))).toEqual(
      [inBucket, reimbursement].sort((a, b) => a.localeCompare(b)).map((id) => ({ id, submitterId: 1 })),
    );
    expect(await call(expenses.detail, `/expenses/${reimbursement}`, { id: reimbursement })).toMatchObject({
      Expense: { submitterId: 1, reimburseePersonId: 4, lineItems: [{ id: lineItem, signoffs: [{ seat: "SUBMITTER", signerUserId: 4 }] }] },
    });
  });
});

describeDb("nav badge counts", () => {
  beforeEach(async () => {
    expenseId = await seedExpense({ state: "owner_approval", submitterId: 1 });
    lineItemId = await seedLineItem(expenseId);
    approvalId = await seedApproval(expenseId, lineItemId, { budgetOwnerId: OWN_BUCKET });
  });

  it("counts a line awaiting the bucket approver's approval, and nothing for an outsider", async () => {
    as(APPROVER);
    expect(await signoffsAwaitingCount(principal(APPROVER))).toBe(1);
    expect(await signoffsAwaitingCount(principal(OUTSIDER))).toBe(0);
  });

  it("skips expenses out of owner approval, lines already approved, the caller's own, and reimbursements with no reimbursee, and examines a capped number of expenses", async () => {
    as(APPROVER);
    for (const opts of [{ state: "rejected" }, { state: "qb_pending" }, { state: "owner_approval", submitterId: APPROVER }, { state: "owner_approval", needsReimbursement: true }]) {
      const id = await seedExpense({ submitterId: 1, ...opts });
      await seedApproval(id, await seedLineItem(id), { budgetOwnerId: OWN_BUCKET });
    }
    const approved = await seedExpense({ state: "owner_approval", submitterId: 1 });
    await seedApproval(approved, await seedLineItem(approved), { budgetOwnerId: OWN_BUCKET, status: "approved", decidedByUserId: 9 });
    expect(await signoffsAwaitingCount(principal(APPROVER))).toBe(1);

    for (let i = 0; i < SIGNOFF_BADGE_EXPENSE_CAP; i++) {
      const id = await seedExpense({ state: "owner_approval", submitterId: 1 });
      await seedApproval(id, await seedLineItem(id), { budgetOwnerId: OWN_BUCKET });
    }
    expect(await signoffsAwaitingCount(principal(APPROVER))).toBe(SIGNOFF_BADGE_EXPENSE_CAP);
  });

  it("counts a line finance moved into the caller's bucket", async () => {
    as(APPROVER);
    const id = await seedExpense({ state: "owner_approval", submitterId: 1 });
    await seedApproval(id, await seedLineItem(id), { budgetOwnerId: OWN_BUCKET, status: "finance_assigned" });
    expect(await signoffsAwaitingCount(principal(APPROVER))).toBe(2);
  });

  it("older expenses already past the caller's approval do not crowd out a newer one awaiting it", async () => {
    as(APPROVER);
    const old = new Date("2026-01-01");
    for (let i = 0; i <= SIGNOFF_BADGE_EXPENSE_CAP; i++) {
      const id = await seedExpense({ state: "qb_pending", submitterId: 1 });
      const line = await seedLineItem(id);
      await seedApproval(id, line, { budgetOwnerId: OWN_BUCKET, status: "approved", decidedByUserId: 9 });
      await db.expense.update({ where: { id }, data: { submittedAt: old } });
    }
    expect(await signoffsAwaitingCount(principal(APPROVER))).toBe(1);
  });

  it("counts held expenses and open reviews as FINANCE's to act on, and nothing for an approver", async () => {
    as(APPROVER);
    await db.expenseHold.create({ data: { orgId: ORG, expenseId, lineItemId, reason: "NO_MATCH", matchedRows: "[]" } });
    await db.expenseFlag.create({ data: { orgId: ORG, expenseId, kind: "QB_DRIFT", audience: "FINANCE" } });
    await db.expenseFlag.create({ data: { orgId: ORG, expenseId, kind: "TAX_ATTACHED", audience: "FINANCE" } });
    const finance = await financeQueueCounts(principal(3, { isFinance: true }));
    expect(finance.accountHolds).toMatchObject({ actionable: 1, total: 1, byReason: { ACCOUNT_HOLD: 1 } });
    expect(finance.quickbooks).toMatchObject({ actionable: 1, total: 1, byReason: { QB_DRIFT: 1 } });
    expect(await financeQueueActionable(principal(APPROVER), 99)).toBe(0);
  });

  it("shows a Board-only viewer the holds without counting them as theirs", async () => {
    as(APPROVER);
    await db.expenseHold.create({ data: { orgId: ORG, expenseId, lineItemId, reason: "NO_MATCH", matchedRows: "[]" } });
    const board = await financeQueueCounts(principal(5, { isBoard: true }));
    expect(board.accountHolds).toMatchObject({ actionable: 0, total: 1 });
    expect(await financeQueueActionable(principal(5, { isBoard: true }), 99)).toBe(0);
  });
});
