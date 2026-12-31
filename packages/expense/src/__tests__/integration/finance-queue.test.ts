/** The finance queue's expense tabs: each reason is read from the record, and counts are this viewer's. */
import { beforeEach, expect, it, vi } from "vitest";
import { describeDb } from "../helpers/db";
import { db } from "../../db";
import { bindPorts, directory, principal, seedApproval, seedExpense, seedHold, seedLineItem, seedOrgSettings, ORG } from "../helpers/seed";
import { finance } from "../../routes";
import { assignOwner } from "../../services/approvalService";
import { setDepreciationCycle, submitCapitalReview } from "../../services/capitalService";
import { recordBoardAuthorization, setReimbursee } from "../../services/signoffService";
import { financeQueueActionable, financeQueueCounts, financeQueueRows } from "../../services/financeQueueService";
import { expenseActionCounts, expensesAwaitingMyApproval, signoffsAwaitingCount } from "../../services/badgeCounts";
import { raiseFlag } from "../../services/flagService";
import { expenseReasons } from "../../services/reasonService";
import { writeAudit } from "../../lib/audit";
import { SYSTEM_ACTOR } from "../../lib/system-actor";

vi.mock("../../services/reasonService", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../services/reasonService")>();
  return { ...mod, expenseReasons: vi.fn(mod.expenseReasons) };
});

const FINANCE = principal(3, { isFinance: true });
const BOARD = principal(5, { isBoard: true });

const codes = async (p: typeof FINANCE, tab: Parameters<typeof financeQueueRows>[1], id: string) =>
  (await financeQueueRows(p, tab)).find((r) => r.expenseId === id)?.reasons.map((x) => x.code) ?? [];

beforeEach(() => {
  bindPorts({ signoff: directory({ approvers: { 100: [2] }, finance: [3], board: [5, 6], households: [[1, 11]] }) });
});

// These suites are not about capital review; with it off, no expense stops at that step.
beforeEach(() => seedOrgSettings({ capitalReviewEnabled: false }));

describeDb("finance queue — expenses tab", () => {
  it("lists the finance steps from the expense's own state, and one row per expense with its reasons", async () => {
    const id = await seedExpense({ state: "capital_review", taxCents: 120, needsReimbursement: true });
    expect(await codes(FINANCE, "expenses", id)).toEqual(["CAPITAL_REVIEW", "REIMBURSEE_TO_NAME", "TAX_NOT_REVIEWED"]);
    const [row] = await financeQueueRows(FINANCE, "expenses");
    expect(row).toMatchObject({ expenseId: id, receiptId: null, vendorName: "Acme", amountCents: 100, currency: "USD" });
    expect(row.reasons.find((x) => x.code === "TAX_NOT_REVIEWED")?.text).toBe("Tax $1.20 not reviewed on the receipt");
  });

  it("drops tax the receipt's finance approval covered", async () => {
    const id = await seedExpense({ state: "qb_pending", taxCents: 120 });
    await db.expenseReceiptReview.create({ data: { expenseId: id, taxReviewRequired: true, reasons: ["tax"], approvedTaxCents: 120 } });
    expect(await codes(FINANCE, "expenses", id)).toEqual([]);
  });

  it("lists a failed intake with the payload's vendor and amount, linking to its receipt", async () => {
    await db.receivedExpensePayload.create({
      data: { orgId: ORG, receiptId: "r-failed", status: "failed", failureReason: "boom", payloadJson: JSON.stringify({ vendorName: "Bolt", receiptTotalCents: 900, receiptDate: "2026-10-02", currency: "USD" }) },
    });
    const [row] = await financeQueueRows(FINANCE, "expenses");
    expect(row).toMatchObject({ expenseId: null, receiptId: "r-failed", vendorName: "Bolt", amountCents: 900, date: "2026-10-02", failureReason: "boom" });
    expect(row.reasons).toEqual([{ code: "INTAKE_FAILED", text: "Receipt didn't become an expense", href: "/receipts/r-failed" }]);
  });

  it("dates an expense with no receipt date by the org's day it was submitted on, not the UTC day", async () => {
    bindPorts({ signoff: directory({ finance: [3] }), orgDay: async (at) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(at) });
    const id = await seedExpense({ state: "capital_review", submittedAt: new Date("2026-12-23T01:30:00Z") });
    expect((await financeQueueRows(FINANCE, "expenses")).find((r) => r.expenseId === id)?.date).toBe("2026-12-22");
  });

  it("carries no stored reason on an expense's row", async () => {
    const id = await seedExpense({ state: "capital_review" });
    const row = (await financeQueueRows(FINANCE, "expenses")).find((r) => r.expenseId === id);
    expect(row).not.toHaveProperty("failureReason");
  });

  it("shows a failed intake's currency as a code: trimmed and upper-cased, or the default when it is not one", async () => {
    for (const [receiptId, currency] of [["r-lower", " eur "], ["r-symbol", "$"]] as const) {
      await db.receivedExpensePayload.create({
        data: { orgId: ORG, receiptId, status: "failed", failureReason: "boom", payloadJson: JSON.stringify({ vendorName: receiptId, receiptTotalCents: 900, currency }) },
      });
    }
    const rows = await financeQueueRows(FINANCE, "expenses");
    expect(Object.fromEntries(rows.map((r) => [r.vendorName, r.currency]))).toMatchObject({ "r-lower": "EUR", "r-symbol": "USD" });
  });

  it("counts a decision for FINANCE not conflicted on the expense, bookkeeping for any FINANCE, and nothing for the Board", async () => {
    await seedExpense({ state: "capital_review", submitterId: 11, needsReimbursement: true });
    expect((await financeQueueCounts(FINANCE)).expenses).toEqual({ actionable: 2, total: 2, byReason: { CAPITAL_REVIEW: 1, REIMBURSEE_TO_NAME: 1 } });
    expect((await financeQueueCounts(BOARD)).expenses).toEqual({ actionable: 0, total: 2, byReason: {} });

    bindPorts({ signoff: directory({ finance: [3], households: [[3, 11]] }) });
    expect((await financeQueueCounts(FINANCE)).expenses).toEqual({ actionable: 1, total: 2, byReason: { CAPITAL_REVIEW: 1 } });
  });

  it("assigning a line's bucket clears its reason", async () => {
    const id = await seedExpense({ state: "assign_ownership" });
    const approvalId = await seedApproval(id, await seedLineItem(id));
    expect(await codes(FINANCE, "expenses", id)).toEqual(["BUCKET_TO_ASSIGN"]);

    await assignOwner(FINANCE, id, approvalId, 100);
    expect(await codes(FINANCE, "expenses", id)).toEqual([]);
  });

  it("naming the reimbursee clears its reason", async () => {
    const id = await seedExpense({ state: "owner_approval", needsReimbursement: true });
    await seedApproval(id, await seedLineItem(id), { budgetOwnerId: 100 });
    expect(await codes(FINANCE, "expenses", id)).toEqual(["REIMBURSEE_TO_NAME"]);

    await setReimbursee(ORG, id, { personId: 1 }, FINANCE);
    expect(await codes(FINANCE, "expenses", id)).toEqual([]);
  });

  it("each capital step clears its own reason, and the next step's takes its place", async () => {
    const id = await seedExpense({ state: "capital_review" });
    const lineItemId = await seedLineItem(id);
    expect(await codes(FINANCE, "expenses", id)).toEqual(["CAPITAL_REVIEW"]);

    await submitCapitalReview(FINANCE, id, { lineItems: [{ lineItemId, isCapital: true, capitalBudgetOwnerId: 100 }] });
    expect(await codes(FINANCE, "expenses", id)).toEqual(["DEPRECIATION_CYCLE"]);

    await setDepreciationCycle(FINANCE, id, { items: [{ lineItemId, depreciationYears: 5, budgetOwnerId: 100 }] });
    expect(await codes(FINANCE, "expenses", id)).toEqual([]);
  });

  it("gives a viewer with neither role nothing", async () => {
    await seedExpense({ state: "capital_review" });
    expect(await financeQueueActionable(principal(2), 99)).toBe(0);
    expect(await financeQueueRows(principal(2), "expenses")).toEqual([]);
  });
});

describeDb("finance queue — QuickBooks tab", () => {
  it("reads failed posts and AMBIGUOUS from the match state, and the three reviews from their rows", async () => {
    const failed = await seedExpense({ state: "qb_complete" });
    await db.expense.update({ where: { id: failed }, data: { qbMatchState: "NEEDS_FINANCE", qbFirstFailedAt: new Date(), qbLastError: "timeout" } });
    const ambiguous = await seedExpense({ state: "qb_complete" });
    await db.expense.update({ where: { id: ambiguous }, data: { qbMatchState: "AMBIGUOUS" } });
    const drift = await seedExpense({ state: "qb_complete" });
    await raiseFlag(drift, "QB_DRIFT", "amount, accounts", db, JSON.stringify({ amount: 200, accounts: ["60"] }));
    const dup = await seedExpense({ state: "qb_complete" });
    await raiseFlag(dup, "QB_DUPLICATE_TO_VOID", "needs voiding");

    const rows = await financeQueueRows(FINANCE, "quickbooks");
    const text = (id: string) => rows.find((r) => r.expenseId === id)?.reasons[0].text;
    expect(text(failed)).toBe("Not posted");
    expect(text(ambiguous)).toBe("Several QuickBooks entries match; pick one");
    expect(text(drift)).toBe("Changed in QuickBooks after posting: amount, account");
    expect(text(dup)).toBe("Duplicate entry in QuickBooks needs voiding");
  });

  it("points an AMBIGUOUS reimbursement whose reimbursee has no vendor at the vendor link", async () => {
    const id = await seedExpense({ state: "qb_complete", needsReimbursement: true, reimburseePersonId: 7 });
    await db.expense.update({ where: { id }, data: { qbMatchState: "AMBIGUOUS" } });
    expect((await financeQueueRows(FINANCE, "quickbooks"))[0].reasons[0].text).toBe("The reimbursee has no QuickBooks vendor yet; link one");
  });

  it("lists an outboxed expense stopped for a bucket with no Class, and leaves a retired review out", async () => {
    const id = await seedExpense({ state: "qb_complete" });
    const line = await seedLineItem(id);
    await seedApproval(id, line, { budgetOwnerId: null, status: "approved" });
    await db.expenseEvent.create({ data: { orgId: ORG, expenseId: id } });
    await db.expenseFlag.create({ data: { orgId: ORG, expenseId: id, kind: "QB_NO_CLASS", audience: "FINANCE" } });

    const rows = await financeQueueRows(FINANCE, "quickbooks");
    expect(rows.map((r) => r.reasons.map((x) => [x.code, x.text]))).toEqual([[["QB_NO_CLASS", "A line has no budget bucket, so it has no QuickBooks class"]]]);
  });

  it("names a failed post's error on the expense and leaves it out of the queue", async () => {
    const id = await seedExpense({ state: "qb_complete" });
    await db.expense.update({ where: { id }, data: { qbMatchState: "NEEDS_FINANCE", qbFirstFailedAt: new Date(), qbLastError: "the books map has no payment account" } });
    await writeAudit(db, SYSTEM_ACTOR, { expenseId: id, action: "qb_needs_finance", notes: "the books map has no payment account" });

    expect((await expenseReasons(FINANCE, id)).find((r) => r.code === "QB_POST_FAILED")).toMatchObject({ tab: "qb", actionable: true, detail: "the books map has no payment account" });
    const rows = await financeQueueRows(FINANCE, "quickbooks");
    expect(rows.map((r) => r.reasons.map((x) => [x.code, x.text]))).toEqual([[["QB_POST_FAILED", "Not posted"]]]);
  });

  it("shows a qb_error expense as finance's to retry", async () => {
    const id = await seedExpense({ state: "qb_error" });
    const rows = await financeQueueRows(FINANCE, "quickbooks");
    expect(rows.map((r) => [r.expenseId, r.reasons.map((x) => [x.code, x.text])])).toEqual([[id, [["QB_PROCESSING_FAILED", "Could not be prepared for QuickBooks; fix the cause then retry it, match it or skip it"]]]]);
    expect((await financeQueueCounts(FINANCE)).quickbooks).toMatchObject({ actionable: 1, total: 1 });
  });

});

describeDb("finance queue — account holds tab", () => {
  it("lists one row per held expense with its held line count", async () => {
    const id = await seedExpense({ state: "qb_pending" });
    const [a, b] = [await seedLineItem(id), await seedLineItem(id)];
    for (const lineItemId of [a, b]) await db.expenseHold.create({ data: { orgId: ORG, expenseId: id, lineItemId, reason: "NO_MATCH", matchedRows: "[]" } });
    expect((await financeQueueRows(FINANCE, "accountHolds")).map((r) => r.reasons[0].text)).toEqual(["2 lines have no account rule"]);
  });
});

describeDb("finance queue — To sign and Board tabs", () => {
  async function pending(opts: { receiptTotalCents?: number } = {}) {
    const id = await seedExpense({ state: "qb_pending", receiptTotalCents: opts.receiptTotalCents ?? 100 });
    const line = await seedLineItem(id, { partNumber: null, manualQbAccount: "5000" });
    await seedApproval(id, line, { budgetOwnerId: 100, status: "approved" });
    return { id, line };
  }

  it("counts the Treasurer lines a FINANCE holder may sign under To sign, and none for the Board", async () => {
    const { id } = await pending();
    expect(await codes(FINANCE, "toSign", id)).toEqual(["TREASURER_SIGNATURE"]);
    expect((await financeQueueCounts(FINANCE)).toSign).toMatchObject({ actionable: 1, total: 1 });
    expect((await financeQueueCounts(BOARD)).toSign).toMatchObject({ actionable: 0, total: 0 });
  });

  it("counts the Board's approval of a large purchase for FINANCE only, and shows it to the Board without a count", async () => {
    const { id } = await pending({ receiptTotalCents: 234_000 });
    const [row] = (await financeQueueRows(BOARD, "board")).filter((r) => r.expenseId === id);
    expect(row.reasons.map((x) => x.text)).toContain("Board approval of a $2,340.00 purchase not recorded");
    expect((await financeQueueCounts(FINANCE)).board.byReason).toMatchObject({ BOARD_APPROVAL: 1 });
    expect((await financeQueueCounts(BOARD)).board.byReason.BOARD_APPROVAL).toBeUndefined();

    await db.expense.update({ where: { id }, data: { boardAuthorization: "Board vote 10/1" } });
    expect(await codes(FINANCE, "board", id)).not.toContain("BOARD_APPROVAL");
  });

  it("recording the Board's authorization clears its reason", async () => {
    const { id } = await pending({ receiptTotalCents: 234_000 });
    expect(await codes(FINANCE, "board", id)).toContain("BOARD_APPROVAL");

    await recordBoardAuthorization(FINANCE, id, "Board minutes, item 4");
    expect(await codes(FINANCE, "board", id)).not.toContain("BOARD_APPROVAL");
  });

  it("counts only lines whose earlier steps are done, from the line-actions function, in any open state", async () => {
    const id = await seedExpense({ state: "owner_approval" });
    const [approved, pendingLine] = [await seedLineItem(id, { partNumber: null, manualQbAccount: "5000" }), await seedLineItem(id, { partNumber: null, manualQbAccount: "5000" })];
    await seedApproval(id, approved, { budgetOwnerId: 100, status: "approved" });
    await seedApproval(id, pendingLine, { budgetOwnerId: 100, status: "pending" });
    expect(await codes(FINANCE, "toSign", id)).toEqual(["TREASURER_SIGNATURE"]);
    expect((await financeQueueCounts(FINANCE)).toSign).toMatchObject({ actionable: 1, total: 1, byReason: { TREASURER_SIGNATURE: 1 } });
  });

  it("counts a Board seat only after the Treasurer has signed", async () => {
    bindPorts({ signoff: directory({ orgLevel: [7], finance: [3], board: [5], households: [[1, 8]] }) });
    const id = await seedExpense({ state: "qb_pending", receiptTotalCents: 60_000 });
    const line = await seedLineItem(id, { partNumber: null, manualQbAccount: "5000" });
    await seedApproval(id, line, { budgetOwnerId: 7, status: "approved" });
    expect(await codes(BOARD, "board", id)).not.toContain("BOARD_SIGNATURE");
    await db.expenseLineSignoff.create({ data: { expenseId: id, lineItemId: line, seat: "TREASURER", signerUserId: 3 } });
    expect(await codes(BOARD, "board", id)).toContain("BOARD_SIGNATURE");
    expect((await financeQueueCounts(BOARD)).board.byReason).toMatchObject({ BOARD_SIGNATURE: 1 });
  });

  it("counts a Board signature when no FINANCE holder without a conflict can take the Treasurer seat", async () => {
    bindPorts({ signoff: directory({ approvers: { 100: [2] }, finance: [3], board: [5, 6], households: [[1, 3]] }) });
    const { id } = await pending();
    expect(await codes(BOARD, "board", id)).toEqual(["BOARD_SIGNATURE"]);
    expect(await financeQueueActionable(BOARD, 99)).toBe(1);
  });
});

describeDb("GET finance-queue", () => {
  const read = (tab: string) => finance.financeQueue({ req: new Request(`http://test/api/expense/finance-queue?tab=${tab}`), params: {}, principal: FINANCE });

  it("answers each tab with its own rows", async () => {
    const review = await seedExpense({ state: "capital_review" });
    const held = await seedExpense({ state: "qb_pending" });
    await seedHold(held, await seedLineItem(held));

    expect(await read("expenses")).toEqual({ FinanceQueueRow: [expect.objectContaining({ expenseId: review })] });
    expect(await read("holds")).toEqual({ FinanceQueueRow: [expect.objectContaining({ expenseId: held })] });
  });

  it("refuses a tab it does not have, not an empty list", async () => {
    await expect(read("approvals")).rejects.toMatchObject({ status: 400, message: "tab must be one of: expenses, to_sign, holds, qb, board" });
  });
});

describeDb("finance queue — a failure names its expense", () => {
  it("rejects with the step and the expense whose reasons could not be read, so the route's log points at it", async () => {
    const id = await seedExpense({ state: "capital_review" });
    bindPorts({ signoff: { ...directory({ finance: [3] }), householdsOf: async () => Promise.reject(new Error("checkin is down")) } });
    await expect(financeQueueCounts(FINANCE)).rejects.toThrow(`finance queue: reading the queue reasons of expense ${id} failed: checkin is down`);
  });
});

describeDb("finance queue — a signer held in owner approval", () => {
  it("lists an owner-approval expense whose seat no one without a conflict can fill in the Board tab, as the expense page does", async () => {
    bindPorts({ signoff: directory({ orgLevel: [7], finance: [3], board: [5], households: [[1, 3, 5]] }) });
    const id = await seedExpense({ state: "owner_approval", receiptTotalCents: 100_000 });
    await seedApproval(id, await seedLineItem(id), { budgetOwnerId: 7, status: "approved" });
    expect(await codes(principal(6, { isBoard: true }), "board", id)).toContain("SIGNER_HELD");
  });
});

describeDb("finance queue — line approvals only the Board can give", () => {
  // 1 submitter, 11 their household · 3 FINANCE · 5,6 Board · bucket 7 org-level, 100 approved by 2.
  beforeEach(() => {
    bindPorts({ signoff: directory({ approvers: { 100: [2] }, orgLevel: [7], finance: [3], board: [5, 6], households: [[1, 6]] }) });
  });

  async function awaiting(budgetOwnerId: number) {
    const id = await seedExpense({ state: "owner_approval" });
    await seedApproval(id, await seedLineItem(id, { partNumber: null, manualQbAccount: "5000" }), { budgetOwnerId, status: "pending" });
    return id;
  }

  it("counts an org-level line in green for a Board member without a conflict", async () => {
    const id = await awaiting(7);
    const [row] = (await financeQueueRows(BOARD, "board")).filter((r) => r.expenseId === id);
    expect(row.reasons).toEqual([{ code: "BOARD_LINE_APPROVAL", text: "1 line to approve as Board" }]);
    expect((await financeQueueCounts(BOARD)).board).toMatchObject({ actionable: 1, total: 1, byReason: { BOARD_LINE_APPROVAL: 1 } });
    expect(await financeQueueActionable(BOARD, 99)).toBe(1);
  });

  it("lists it in gray for a Board member in the submitter's household, so they see another Board member must act", async () => {
    const id = await awaiting(7);
    const conflicted = principal(6, { isBoard: true });
    const [row] = (await financeQueueRows(conflicted, "board")).filter((r) => r.expenseId === id);
    expect(row.reasons).toEqual([{ code: "BOARD_LINE_APPROVAL", text: "1 line waits for another Board member's approval: you are conflicted" }]);
    expect((await financeQueueCounts(conflicted)).board).toMatchObject({ actionable: 0, total: 1, byReason: {} });
    expect(await financeQueueActionable(conflicted, 99)).toBe(0);
  });

  it("leaves out a program line its bucket approver can approve, and lists nothing for FINANCE outside the Board", async () => {
    const id = await awaiting(100);
    expect(await codes(BOARD, "board", id)).not.toContain("BOARD_LINE_APPROVAL");
    expect(await codes(FINANCE, "board", await awaiting(7))).not.toContain("BOARD_LINE_APPROVAL");
  });

  it("counts a program line in green when every bucket approver is conflicted", async () => {
    bindPorts({ signoff: directory({ approvers: { 100: [2] }, finance: [3], board: [5, 6], households: [[1, 2]] }) });
    const id = await awaiting(100);
    expect(await codes(BOARD, "board", id)).toEqual(["BOARD_LINE_APPROVAL"]);
  });

  it("counts an org-level line once, green in the Board tab only, for a Board member who also approves a bucket", async () => {
    bindPorts({ signoff: directory({ approvers: { 100: [2], 200: [5] }, orgLevel: [7], finance: [3], board: [5, 6], households: [[1, 6]] }) });
    const orgLine = await awaiting(7);
    const ownBucket = await awaiting(200);
    expect(await codes(BOARD, "board", orgLine)).toEqual(["BOARD_LINE_APPROVAL"]);
    expect(await codes(BOARD, "board", ownBucket)).not.toContain("BOARD_LINE_APPROVAL");
    expect((await financeQueueCounts(BOARD)).board).toMatchObject({ actionable: 1, byReason: { BOARD_LINE_APPROVAL: 1 } });
    expect((await expensesAwaitingMyApproval(BOARD)).map((e) => e.expenseId)).toEqual([ownBucket]);
    expect(await signoffsAwaitingCount(BOARD)).toBe(1);
    expect((await expenseActionCounts(BOARD)).owner_approval).toBe(1);
  });
});

describeDb("finance queue — the Finance review pill", () => {
  const pageActionable = async (p: typeof FINANCE) => Object.values(await financeQueueCounts(p)).reduce((sum, c) => sum + c.actionable, 0);

  async function signable(submittedAt: Date) {
    const id = await seedExpense({ state: "qb_pending", submittedAt });
    const line = await seedLineItem(id, { partNumber: null, manualQbAccount: "5000" });
    await seedApproval(id, line, { budgetOwnerId: 100, status: "approved", decidedByUserId: 2 });
    return { id, line };
  }

  it("matches the page's actionable count at or under the ceiling", async () => {
    await seedExpense({ state: "capital_review", needsReimbursement: true });
    await seedExpense({ state: "capital_review" });
    await signable(new Date("2026-03-01T00:00:00Z"));
    const page = await pageActionable(FINANCE);
    expect(page).toBeGreaterThan(2);
    expect(await financeQueueActionable(FINANCE, page)).toBe(page);
    expect(await financeQueueActionable(FINANCE, 99)).toBe(page);
  });

  it("answers one more than the ceiling once the count passes it", async () => {
    for (let i = 0; i < 4; i++) await seedExpense({ state: "capital_review" });
    expect(await pageActionable(FINANCE)).toBe(4);
    vi.mocked(expenseReasons).mockClear();
    expect(await financeQueueActionable(FINANCE, 2)).toBe(3);
    expect(expenseReasons).toHaveBeenCalledTimes(3);
  });

  it("still counts an older waiting signature behind more than a page of newer Treasurer-signed expenses", async () => {
    await signable(new Date("2026-01-01T00:00:00Z"));
    for (let day = 1; day <= 30; day++) {
      const { id, line } = await signable(new Date(Date.UTC(2026, 1, day)));
      await db.expenseLineSignoff.create({ data: { expenseId: id, lineItemId: line, seat: "TREASURER", signerUserId: 4 } });
    }
    expect((await financeQueueCounts(FINANCE)).toSign).toMatchObject({ actionable: 1 });
    expect(await financeQueueActionable(FINANCE, 99)).toBe(await pageActionable(FINANCE));
  });
});

describeDb("a line waiting on approval counts in one pill: its bucket approver's, or the Board's when no approver can act", () => {
  const APPROVER = principal(2);
  const OTHER_APPROVER = principal(4);

  // 1 submitter · bucket 100 approved by 2 and 4 · bucket 101 approved by no one · 5 Board.
  async function pillsFor(budgetOwnerId: number, conflicted: number[]) {
    bindPorts({ signoff: directory({ approvers: { 100: [2, 4] }, finance: [3], board: [5], households: [[1, ...conflicted]] }) });
    const id = await seedExpense({ state: "owner_approval" });
    await seedApproval(id, await seedLineItem(id, { partNumber: null, manualQbAccount: "5000" }), { budgetOwnerId, status: "pending" });
    return {
      approver: await signoffsAwaitingCount(APPROVER),
      otherApprover: await signoffsAwaitingCount(OTHER_APPROVER),
      board: (await signoffsAwaitingCount(BOARD)) + (await financeQueueActionable(BOARD, 99)),
    };
  }

  it.each([
    ["counts for each approver, not the Board, while they can approve it", 100, [], { approver: 1, otherApprover: 1, board: 0 }],
    ["counts for the one approver without a conflict of interest, not the Board", 100, [2], { approver: 0, otherApprover: 1, board: 0 }],
    ["counts for the Board when every approver has a conflict of interest", 100, [2, 4], { approver: 0, otherApprover: 0, board: 1 }],
    ["counts for the Board when the bucket has no approver", 101, [], { approver: 0, otherApprover: 0, board: 1 }],
  ])("%s", async (_name, bucket, conflicted, pills) => {
    expect(await pillsFor(bucket, conflicted)).toEqual(pills);
  });
});
