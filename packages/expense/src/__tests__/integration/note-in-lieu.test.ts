/** An expense on a signed note against the real database: the Board's recorded decision, Skip in its place, the limit, and the count of earlier notes. */
import { beforeEach, expect, it } from "vitest";
import { describeDb } from "../helpers/db";
import { db } from "../../db";
import { bindPorts, directory, principal, seedApproval, seedExpense, seedHold, seedLineItem, signAllLines, ORG } from "../helpers/seed";
import { checkAndProcessExpense } from "../../lib/expense-qb-processor";
import { unsignedLines } from "../../lib/signoff-facts";
import { detail } from "../../routes/expenses";
import { expenseActionCounts } from "../../services/badgeCounts";
import { earlierNotes } from "../../services/earlierNotes";
import { financeQueueRows } from "../../services/financeQueueService";
import { skipExpenseQb } from "../../services/qbMatchService";
import { updateExpenseSettings } from "../../services/settingsService";
import { recordBoardAuthorization } from "../../services/signoffService";

const FINANCE = principal(3, { isFinance: true });
const BOARD = principal(5, { isBoard: true });
const REFUSED = { basis: "not_to_book", reason: "The Board refused it on 2026-12-01" } as const;

// purchaser 1 · owner 2 · finance 3 and 4 · board 5 · bucket 100 org-level, bucket 200 a program's
beforeEach(() => bindPorts({ signoff: directory({ approvers: { 200: [2] }, orgLevel: [100], finance: [3, 4], board: [5], merged: { 21: 1 } }) }));

interface Seed { reimbursement?: boolean; totalCents: number; bucket: number; note?: boolean; state?: string }

/** An expense with its lines approved and every seat signed, and no Board decision recorded. */
async function signed({ reimbursement = false, totalCents, bucket, note = true, state = "qb_pending" }: Seed): Promise<string> {
  const id = await seedExpense({
    state,
    receiptTotalCents: totalCents,
    needsReimbursement: reimbursement,
    ...(reimbursement ? { reimburseePersonId: 1 } : {}),
    ...(note ? { noteInLieuReason: "lost" } : {}),
  });
  const line = await seedLineItem(id, { partNumber: null, manualQbAccount: "5000", unitPriceCents: totalCents, totalPriceCents: totalCents });
  await seedApproval(id, line, { budgetOwnerId: bucket, status: "approved" });
  await signAllLines(id);
  if (!reimbursement) await db.expenseLineSignoff.create({ data: { expenseId: id, lineItemId: line, seat: "BOARD", signerUserId: 9002 } });
  await db.expense.update({ where: { id }, data: { boardAuthorization: null } });
  return id;
}

const row = (id: string) => db.expense.findUniqueOrThrow({ where: { id } });
const holds = async (id: string) => [...(await unsignedLines(db, await row(id))).values()].flat();
const events = (id: string) => db.expenseEvent.count({ where: { expenseId: id } });
const boardCodes = async (id: string) => (await financeQueueRows(FINANCE, "board")).find((r) => r.expenseId === id)?.reasons.map((r) => r.code) ?? [];

const NOTES: [string, Seed][] = [
  ["a $50 reimbursement note", { reimbursement: true, totalCents: 5_000, bucket: 200 }],
  ["an unauthorized card-charge note", { totalCents: 60_000, bucket: 100 }],
];

describeDb("a note that needs the Board's decision", () => {
  it.each(NOTES)("%s, fully signed, waits in the finance queue until the decision is recorded, then drains", async (_name, seed) => {
    const id = await signed(seed);
    await checkAndProcessExpense(ORG, id);
    expect(await holds(id)).toEqual(["BOARD_APPROVAL"]);
    expect(await boardCodes(id)).toContain("BOARD_APPROVAL");
    expect(await events(id)).toBe(0);

    await recordBoardAuthorization(FINANCE, id, "Agreed to pay (Board decision by email, 2026-12-01)");
    expect(await boardCodes(id)).not.toContain("BOARD_APPROVAL");
    expect(await events(id)).toBe(1);
  });

  it.each(NOTES)("%s: a skip closes it unposted and takes it out of the queue", async (_name, seed) => {
    const id = await signed(seed);
    await skipExpenseQb(FINANCE, id, REFUSED);
    expect(await row(id)).toMatchObject({ stage: "qb_complete", state: "qb_complete", qbMatchState: "SKIPPED", qbTxnId: null });
    expect(await boardCodes(id)).toEqual([]);
    await checkAndProcessExpense(ORG, id);
    expect(await events(id)).toBe(0);
    expect(await db.expenseAuditLog.findFirst({ where: { expenseId: id, action: "qb_skipped" } })).toMatchObject({ userId: 3, notes: REFUSED.reason });
    // Finance tells the person, so no outcome email is owed.
    expect(await db.expenseOutcomeNotice.count({ where: { expenseId: id, doneAt: null } })).toBe(0);
    await expect(recordBoardAuthorization(FINANCE, id, "late")).rejects.toMatchObject({ status: 400 });
  });

  it("holds a note before its lines are approved too, whatever step it is in", async () => {
    const id = await seedExpense({ state: "owner_approval", needsReimbursement: true, reimburseePersonId: 1, receiptTotalCents: 5_000, noteInLieuReason: "lost" });
    await seedApproval(id, await seedLineItem(id), { budgetOwnerId: 200 });
    expect(await boardCodes(id)).toContain("BOARD_APPROVAL");
  });

  it.each([
    ["a $49.99 reimbursement note in a program bucket", { reimbursement: true, totalCents: 4_999, bucket: 200 }],
    ["an Everyday card-charge note", { totalCents: 6_000, bucket: 100 }],
    ["a card-charge note in a program bucket", { totalCents: 60_000, bucket: 200 }],
    ["a $50 org-level reimbursement with a receipt", { reimbursement: true, totalCents: 5_000, bucket: 100, note: false }],
  ] as [string, Seed][])("%s takes no Board decision and drains once signed", async (_name, seed) => {
    const id = await signed(seed);
    expect(await holds(id)).toEqual([]);
    expect(await boardCodes(id)).toEqual([]);
    await expect(recordBoardAuthorization(FINANCE, id, "x")).rejects.toMatchObject({ status: 400 });
    await checkAndProcessExpense(ORG, id);
    expect(await events(id)).toBe(1);
  });

  it("follows the limit: FINANCE lowers it and returns it to $50, and only the Board raises it", async () => {
    const id = await signed({ reimbursement: true, totalCents: 4_000, bucket: 200 });
    expect(await holds(id)).toEqual([]);
    await updateExpenseSettings(ORG, { noteInLieuLimitCents: 4_000 }, FINANCE);
    expect(await holds(id)).toEqual(["BOARD_APPROVAL"]);
    await updateExpenseSettings(ORG, { noteInLieuLimitCents: 5_000 }, FINANCE);
    await expect(updateExpenseSettings(ORG, { noteInLieuLimitCents: 5_001 }, FINANCE)).rejects.toMatchObject({ status: 403 });
    await updateExpenseSettings(ORG, { noteInLieuLimitCents: 10_000 }, BOARD);
    expect(await holds(await signed({ reimbursement: true, totalCents: 9_999, bucket: 200 }))).toEqual([]);
  });
});

describeDb("Skip while an expense waits for the Board", () => {
  it("closes a $2,000 purchase with a receipt", async () => {
    const id = await signed({ totalCents: 200_000, bucket: 200, note: false });
    await skipExpenseQb(FINANCE, id, REFUSED);
    expect(await row(id)).toMatchObject({ stage: "qb_complete", qbMatchState: "SKIPPED" });
    expect(await events(id)).toBe(0);
  });

  it("closes one still in owner approval, its open exception and account hold with it", async () => {
    const id = await seedExpense({ state: "owner_approval", receiptTotalCents: 200_000 });
    const line = await seedLineItem(id);
    await seedApproval(id, line, { budgetOwnerId: 200, status: "exception_raised" });
    await seedHold(id, line);
    await skipExpenseQb(FINANCE, id, REFUSED);
    expect(await financeQueueRows(FINANCE, "expenses")).toEqual([]);
    expect(await financeQueueRows(FINANCE, "accountHolds")).toEqual([]);
    expect((await expenseActionCounts(FINANCE)).owner_exception).toBe(0);
  });

  it("is refused to a conflicted finance holder, to anyone without FINANCE, and without a reason", async () => {
    const id = await signed({ reimbursement: true, totalCents: 5_000, bucket: 200 });
    await expect(skipExpenseQb(principal(1, { isFinance: true }), id, REFUSED)).rejects.toMatchObject({ status: 403 });
    await expect(skipExpenseQb(BOARD, id, REFUSED)).rejects.toMatchObject({ status: 403 });
    await expect(skipExpenseQb(FINANCE, id, { ...REFUSED, reason: " " })).rejects.toMatchObject({ status: 400 });
    expect(await row(id)).toMatchObject({ stage: "qb_pending", qbMatchState: "UNMATCHED" });
  });

  it("is refused as booked by hand, which would stand in for the Board's decision", async () => {
    const id = await signed({ reimbursement: true, totalCents: 5_000, bucket: 200 });
    await expect(skipExpenseQb(FINANCE, id, { basis: "booked_by_hand", reason: "Bill 12" })).rejects.toMatchObject({ status: 409 });
    expect(await row(id)).toMatchObject({ stage: "qb_pending", qbMatchState: "UNMATCHED" });
  });

  it("is refused on an open expense that doesn't wait for the Board, or no longer does", async () => {
    const small = await signed({ totalCents: 10_000, bucket: 200, note: false });
    await expect(skipExpenseQb(FINANCE, small, REFUSED)).rejects.toMatchObject({ status: 409 });
    const decided = await signed({ totalCents: 200_000, bucket: 200, note: false });
    await db.expense.update({ where: { id: decided }, data: { boardAuthorization: "Board vote" } });
    await expect(skipExpenseQb(FINANCE, decided, REFUSED)).rejects.toMatchObject({ status: 409 });
  });
});

describeDb("the count of earlier notes", () => {
  const DAY = 86_400_000;
  const approvedNote = (over: Parameters<typeof seedExpense>[0] = {}) => seedExpense({ state: "qb_complete", noteInLieuReason: "lost", ...over });

  it("counts the purchaser's other approved notes in the last 12 months, merged records included", async () => {
    const id = await approvedNote({ needsReimbursement: true, reimburseePersonId: 1, submitterId: 7 });
    await approvedNote({ needsReimbursement: true, reimburseePersonId: 1, submitterId: 8 });
    await approvedNote({ submitterId: 1 });
    await approvedNote({ submitterId: 21 });

    await approvedNote({ submitterId: 1, submittedAt: new Date(Date.now() - 400 * DAY) });
    await approvedNote({ needsReimbursement: true, reimburseePersonId: 9, submitterId: 1 });
    await approvedNote({ submitterId: 1, state: "owner_approval" });
    await approvedNote({ submitterId: 1, state: "rejected" });
    await seedExpense({ state: "qb_complete", submitterId: 1 });
    expect(await earlierNotes(await row(id))).toEqual({ count: 3 });
  });

  it("leaves out a note the Board refused, and counts one booked by hand", async () => {
    const id = await approvedNote({ needsReimbursement: true, reimburseePersonId: 1 });
    await skipExpenseQb(FINANCE, await signed({ reimbursement: true, totalCents: 5_000, bucket: 200 }), REFUSED);
    expect(await earlierNotes(await row(id))).toEqual({ count: 0 });
    const byHand = await approvedNote({ needsReimbursement: true, reimburseePersonId: 1 });
    await db.expense.update({ where: { id: byHand }, data: { qbMatchState: "UNBOOKED" } });
    await skipExpenseQb(FINANCE, byHand, { basis: "booked_by_hand", reason: "Bill 12" });
    expect(await earlierNotes(await row(id))).toEqual({ count: 1 });
  });

  it("is on the detail read of a note for finance and the Board only, and never on a receipt's", async () => {
    const read = async (id: string, p: typeof FINANCE) => detail({ req: new Request("http://localhost/"), params: { id }, principal: p });
    const id = await signed({ reimbursement: true, totalCents: 5_000, bucket: 200 });
    for (const p of [FINANCE, BOARD]) expect(await read(id, p)).toMatchObject({ ExpenseEarlierNotes: { count: 0 } });
    expect(await read(id, principal(2))).not.toHaveProperty("ExpenseEarlierNotes");
    expect(await read(await signed({ totalCents: 5_000, bucket: 200, note: false }), FINANCE)).not.toHaveProperty("ExpenseEarlierNotes");
  });
});
