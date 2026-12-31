/**
 * A card charge in an org-level bucket takes no approval step (Financial Policy §XII.4): the system
 * approves it when the line lands in the bucket, takes the approval back when it leaves, and derives
 * it again when the bucket's org-level flag changes. Against the real database.
 */
import { beforeEach, it, expect, vi } from "vitest";
import { describeDb } from "../helpers/db";
import { db } from "../../db";
import { bindPorts, directory, principal, seedApproval, seedExpense, seedLineItem, seedOrgSettings, seedPartOwner, ORG } from "../helpers/seed";
import { holdBucketLines, signLine } from "../../services/signoffService";
import { approveLine, assignOwner, financeAssign, raiseException } from "../../services/approvalService";
import { initFinancialFlow } from "../../lib/financial-flow";
import type { LineItemOwnerApprovalStatus } from "../../generated/prisma/enums";

const FINANCE = principal(3, { isFinance: true });
const GTIN = "0000000000017";
// Bucket 7 is org-level, 101 another org-level one, 100 a program's with approver 2.
const ports = () => bindPorts({ signoff: directory({ orgLevel: [7, 101], approvers: { 100: [2] }, finance: [3, 4], board: [5] }) });

const approvalOf = (id: number) => db.lineItemOwnerApproval.findUniqueOrThrow({ where: { id } });
const state = async (id: string) => (await db.expense.findUniqueOrThrow({ where: { id } })).state;
const audits = (expenseId: string, action: string) => db.expenseAuditLog.count({ where: { expenseId, action } });

// Not Everyday and with no Board authorization, so a signed Treasurer seat still leaves the Board seat open.
async function line(opts: { state: string; budgetOwnerId: number | null; status: LineItemOwnerApprovalStatus; needsReimbursement?: boolean }) {
  const id = await seedExpense({ state: opts.state, receiptTotalCents: 60_000, needsReimbursement: opts.needsReimbursement, reimburseePersonId: opts.needsReimbursement ? 1 : undefined });
  const li = await seedLineItem(id, { gtin13: GTIN, partNumber: null, manualQbAccount: "5000" });
  return { id, li, approvalId: await seedApproval(id, li, { budgetOwnerId: opts.budgetOwnerId, status: opts.status }) };
}

beforeEach(async () => {
  ports();
  await seedOrgSettings({ capitalReviewEnabled: false });
});

describeDb("the system's approval when a line lands in an org-level bucket", () => {
  it("a card charge mapped to one at intake is approved naming nobody, and audited", async () => {
    const id = await seedExpense({ state: "pending" });
    await seedLineItem(id, { gtin13: GTIN });
    await seedPartOwner({ gtin13: GTIN, budgetOwnerId: 7 });

    await initFinancialFlow(id, ORG);

    const [a] = await db.lineItemOwnerApproval.findMany({ where: { expenseId: id } });
    expect(a).toMatchObject({ budgetOwnerId: 7, status: "approved", decidedByUserId: null });
    expect(await audits(id, "line_item_approved_org_level")).toBe(1);
  });

  it("a reimbursement keeps its approval step", async () => {
    const id = await seedExpense({ state: "pending", needsReimbursement: true, reimburseePersonId: 1 });
    await seedLineItem(id, { gtin13: GTIN });
    await seedPartOwner({ gtin13: GTIN, budgetOwnerId: 7 });

    await initFinancialFlow(id, ORG);

    const [a] = await db.lineItemOwnerApproval.findMany({ where: { expenseId: id } });
    expect(a).toMatchObject({ budgetOwnerId: 7, status: "pending" });
  });

  it("FINANCE assigning one moves the expense past owner approval with no approver", async () => {
    const { id, approvalId } = await line({ state: "assign_ownership", budgetOwnerId: null, status: "pending" });

    await assignOwner(FINANCE, id, approvalId, 7);

    expect(await approvalOf(approvalId)).toMatchObject({ status: "approved", decidedByUserId: null });
    expect(await state(id)).toBe("qb_pending");
  });

  it("refuses an exception on it", async () => {
    const { id, approvalId } = await line({ state: "owner_approval", budgetOwnerId: 7, status: "pending" });
    await expect(raiseException(FINANCE, id, approvalId, "not ours")).rejects.toMatchObject({ status: 409 });
  });
});

describeDb("FINANCE moving a system-approved line", () => {
  it("into a program bucket, it waits for that bucket's approver", async () => {
    const { id, approvalId } = await line({ state: "qb_pending", budgetOwnerId: 7, status: "approved" });

    await financeAssign(FINANCE, id, approvalId, 100);

    expect(await approvalOf(approvalId)).toMatchObject({ status: "finance_assigned", budgetOwnerId: 100 });
    expect(await state(id)).toBe("owner_approval");
    expect(await audits(id, "finance_moved_line")).toBe(1);
  });

  it("into another org-level bucket, the system approves it again", async () => {
    const { id, approvalId } = await line({ state: "qb_pending", budgetOwnerId: 7, status: "approved" });

    await financeAssign(FINANCE, id, approvalId, 101);

    expect(await approvalOf(approvalId)).toMatchObject({ status: "approved", budgetOwnerId: 101, decidedByUserId: null });
    expect(await state(id)).toBe("qb_pending");
  });

  it("is refused once the Treasurer has signed", async () => {
    const { id, li, approvalId } = await line({ state: "qb_pending", budgetOwnerId: 7, status: "approved" });
    await signLine(FINANCE, li, "TREASURER");

    await expect(financeAssign(principal(4, { isFinance: true }), id, approvalId, 100)).rejects.toMatchObject({ status: 409 });
    expect(await approvalOf(approvalId)).toMatchObject({ status: "approved", budgetOwnerId: 7 });
  });
});

describeDb("changing a bucket's org-level flag", () => {
  it("to a program bucket reopens its system-approved card charges, and their later seats go", async () => {
    const { id, li, approvalId } = await line({ state: "qb_pending", budgetOwnerId: 7, status: "approved" });
    await signLine(FINANCE, li, "TREASURER");

    await holdBucketLines(7, false, async () => {});

    expect(await approvalOf(approvalId)).toMatchObject({ status: "pending", budgetOwnerId: 7 });
    expect(await db.expenseLineSignoff.count({ where: { lineItemId: li } })).toBe(0);
    expect(await state(id)).toBe("owner_approval");
  });

  it("to a program bucket leaves it no approvers, so a Board member approves its line only with a reason", async () => {
    const { id, approvalId } = await line({ state: "qb_pending", budgetOwnerId: 7, status: "approved" });
    await holdBucketLines(7, false, async () => {});
    bindPorts({ signoff: directory({ finance: [3, 4], board: [5] }) });
    const board = principal(5, { isBoard: true });

    await expect(approveLine(board, id, approvalId)).rejects.toMatchObject({ status: 400 });
    expect(await approvalOf(approvalId)).toMatchObject({ status: "pending" });

    await approveLine(board, id, approvalId, "No approver named yet");
    expect(await approvalOf(approvalId)).toMatchObject({ status: "approved", decidedByUserId: 5, notes: "No approver named yet" });
  });

  it("to a program bucket keeps a fully signed line frozen, while an unsigned line on the same expense reopens", async () => {
    const { id, li: signed, approvalId: signedApproval } = await line({ state: "qb_pending", budgetOwnerId: 7, status: "approved" });
    const open = await seedLineItem(id, { gtin13: GTIN, partNumber: null, manualQbAccount: "5000" });
    const openApproval = await seedApproval(id, open, { budgetOwnerId: 7, status: "approved" });
    await signLine(FINANCE, signed, "TREASURER");
    await signLine(principal(5, { isBoard: true }), signed, "BOARD");
    await signLine(FINANCE, open, "TREASURER");

    await holdBucketLines(7, false, async () => {});

    expect(await approvalOf(signedApproval)).toMatchObject({ status: "approved", decidedByUserId: null });
    expect(await db.expenseLineSignoff.count({ where: { lineItemId: signed } })).toBe(2);
    expect(await db.expenseAuditLog.findMany({ where: { expenseId: id, action: "signoff_kept_frozen" }, select: { lineItemId: true, valueBefore: true } })).toEqual([{ lineItemId: signed, valueBefore: "BOARD,TREASURER" }]);
    expect(await approvalOf(openApproval)).toMatchObject({ status: "pending" });
    expect(await db.expenseLineSignoff.count({ where: { lineItemId: open } })).toBe(0);
    expect(await state(id)).toBe("owner_approval");
  });

  it("to a program bucket twice audits a fully signed line as kept once", async () => {
    const { id, li } = await line({ state: "qb_pending", budgetOwnerId: 7, status: "approved" });
    const open = await seedLineItem(id, { gtin13: GTIN, partNumber: null, manualQbAccount: "5000" });
    await seedApproval(id, open, { budgetOwnerId: 7, status: "approved" });
    await signLine(FINANCE, li, "TREASURER");
    await signLine(principal(5, { isBoard: true }), li, "BOARD");

    await holdBucketLines(7, false, async () => {});
    await holdBucketLines(7, false, async () => {});

    expect(await db.expenseLineSignoff.count({ where: { lineItemId: li } })).toBe(2);
    expect(await db.expenseAuditLog.count({ where: { expenseId: id, action: "signoff_kept_frozen" } })).toBe(1);
  });

  it("to org-level approves its pending card charges, and leaves reimbursements pending", async () => {
    const card = await line({ state: "owner_approval", budgetOwnerId: 100, status: "pending" });
    const reimbursement = await line({ state: "owner_approval", budgetOwnerId: 100, status: "pending", needsReimbursement: true });

    await holdBucketLines(100, true, async () => {});

    expect(await approvalOf(card.approvalId)).toMatchObject({ status: "approved", decidedByUserId: null });
    expect(await state(card.id)).toBe("qb_pending");
    expect(await approvalOf(reimbursement.approvalId)).toMatchObject({ status: "pending" });
  });

  it("an expense already in QuickBooks refuses the change to a program bucket, naming the expense", async () => {
    const { id, approvalId } = await line({ state: "qb_pending", budgetOwnerId: 7, status: "approved" });
    await db.expense.update({ where: { id }, data: { qbTxnId: "4242" } });

    await expect(holdBucketLines(7, false, async () => {})).rejects.toMatchObject({ status: 409, message: `Expense ${id}: The expense is already in QuickBooks; correct it there` });

    expect(await approvalOf(approvalId)).toMatchObject({ status: "approved", budgetOwnerId: 7 });
  });

  it("a failure while its lines are read stops the change and is not blamed on the expense", async () => {
    const { id, approvalId } = await line({ state: "owner_approval", budgetOwnerId: 7, status: "approved" });
    await seedApproval(id, await seedLineItem(id), { budgetOwnerId: 100, status: "pending" });
    // Within the Everyday limits, so the count of lines awaiting the Board never reads the expense's buckets.
    await db.expense.update({ where: { id }, data: { everydayWithinLimits: true } });
    const down = new Error("checkin is down");
    bindPorts({ signoff: { ...directory({ orgLevel: [7] }), bucketApprovers: async () => { throw down; } } });
    const change = vi.fn(async () => {});

    await expect(holdBucketLines(7, false, change)).rejects.toBe(down);

    expect(change).not.toHaveBeenCalled();
    expect(await approvalOf(approvalId)).toMatchObject({ status: "approved", budgetOwnerId: 7 });
  });

  it("a refused change keeps every approval as it was", async () => {
    const { approvalId } = await line({ state: "owner_approval", budgetOwnerId: 100, status: "pending" });

    await expect(holdBucketLines(100, true, async () => { throw new Error("refused"); })).rejects.toThrow("refused");

    expect(await approvalOf(approvalId)).toMatchObject({ status: "pending" });
  });
});
