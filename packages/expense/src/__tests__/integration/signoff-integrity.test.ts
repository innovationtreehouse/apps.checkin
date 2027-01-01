/**
 * Integrity of the sign-off chain against the real database: seats in order after the line's
 * approval, seats tied to the payee, valid buckets, independent flag check-offs, serialized sign-offs, and the payee carried
 * into the outbox.
 */
import { beforeEach, it, expect } from "vitest";
import { describeDb } from "../helpers/db";
import { db } from "../../db";
import { bindPorts, directory, principal, seedApproval, seedExpense, seedLineItem, signAllLines, seedOrgSettings, ORG, seedSubmitterSeat } from "../helpers/seed";
import { setReimbursee, signaturesWaiting, signLine } from "../../services/signoffService";
import { submitterConfirmations } from "../../services/submitterSeatService";
import { approveLine, assignOwner, financeAssign, raiseException } from "../../services/approvalService";
import { checkOffFlag, raiseFlag } from "../../services/flagService";
import { checkAndProcessExpense } from "../../lib/expense-qb-processor";
import { updateExpenseSettings } from "../../services/settingsService";

const FINANCE = principal(3, { isFinance: true });
const BOARD = principal(5, { isBoard: true });
const refused = (pattern: RegExp) => ({ status: 403, message: expect.stringMatching(pattern) });
const seatsOf = async (lineItemId: number) =>
  (await db.expenseLineSignoff.findMany({ where: { lineItemId }, orderBy: { id: "asc" } })).map((s) => [s.seat, s.signerUserId]);

describeDb("seats follow the line's approval", () => {
  it("nobody signs as Treasurer before the line has a bucket and is approved, not even the Board", async () => {
    bindPorts({ signoff: directory({ approvers: { 100: [2] }, finance: [3], board: [5] }) });
    const id = await seedExpense({ state: "assign_ownership" });
    const li = await seedLineItem(id);
    await seedApproval(id, li, { budgetOwnerId: null });

    await expect(signLine(FINANCE, li, "TREASURER")).rejects.toMatchObject({ status: 403, message: expect.stringMatching(/not approved yet/) });
    await expect(signLine(BOARD, li, "TREASURER")).rejects.toMatchObject({ status: 403 });
    expect(await seatsOf(li)).toEqual([]);
  });

  it("a line moved to another bucket has nothing after its approval to void, and waits for the new bucket's approver", async () => {
    bindPorts({ signoff: directory({ approvers: { 100: [2], 101: [4] }, finance: [3], board: [5] }) });
    const id = await seedExpense({ state: "owner_approval", needsReimbursement: true, reimburseePersonId: 1 });
    const li = await seedLineItem(id);
    const approvalId = await seedApproval(id, li, { budgetOwnerId: 100 });
    await seedSubmitterSeat(li, 1);

    await raiseException(principal(2), id, approvalId, "not ours");
    await financeAssign(FINANCE, id, approvalId, 101);

    expect(await seatsOf(li)).toEqual([["SUBMITTER", 1]]);
    expect(await db.expenseAuditLog.count({ where: { expenseId: id, action: "signoff_voided" } })).toBe(0);
    await expect(signLine(FINANCE, li, "TREASURER")).rejects.toMatchObject({ status: 403 });
    await expect(approveLine(principal(2), id, approvalId)).rejects.toMatchObject({ status: 403 });
    await approveLine(principal(4), id, approvalId);
    await signLine(FINANCE, li, "TREASURER");
  });
});

describeDb("a line is assigned only to a live bucket", () => {
  it("FINANCE cannot assign an unknown or archived bucket", async () => {
    const id = await seedExpense({ state: "assign_ownership" });
    const li = await seedLineItem(id);
    const approvalId = await seedApproval(id, li, { budgetOwnerId: null });
    await expect(assignOwner(FINANCE, id, approvalId, 555)).rejects.toMatchObject({ status: 400 });
    await expect(assignOwner(FINANCE, id, approvalId, 999)).rejects.toMatchObject({ status: 400 });

    const flow = await seedExpense({ state: "owner_approval" });
    const exception = await seedApproval(flow, await seedLineItem(flow), { budgetOwnerId: 100, status: "exception_raised" });
    await expect(financeAssign(FINANCE, flow, exception, 999)).rejects.toMatchObject({ status: 400 });

    expect((await db.lineItemOwnerApproval.findFirst({ where: { id: approvalId } }))!.budgetOwnerId).toBeNull();
  });
});

describeDb("seats follow the payee", () => {
  it("a known reimbursee cannot be changed, and its seats stand", async () => {
    bindPorts({ signoff: directory({ approvers: { 100: [2] }, finance: [3, 4], board: [5] }) });
    const id = await seedExpense({ state: "owner_approval", needsReimbursement: true, reimburseePersonId: 7 });
    const li = await seedLineItem(id);
    await seedApproval(id, li, { budgetOwnerId: 100, status: "approved", decidedByUserId: 2 });
    await seedSubmitterSeat(li, 7);
    await signLine(FINANCE, li, "TREASURER");

    await expect(setReimbursee(ORG, id, { personId: 9 }, principal(4, { isFinance: true }))).rejects.toMatchObject({ status: 409 });

    expect((await db.expense.findFirst({ where: { id } }))!.reimburseePersonId).toBe(7);
    expect(await seatsOf(li)).toEqual([["SUBMITTER", 7], ["TREASURER", 3]]);
    expect(await db.expenseAuditLog.count({ where: { expenseId: id, action: "reimbursee_set" } })).toBe(0);
  });

  it("two FINANCE holders naming a reimbursee at once: one wins, the other is refused", async () => {
    bindPorts({ signoff: directory({ finance: [3, 4] }) });
    const id = await seedExpense({ state: "owner_approval", needsReimbursement: true });

    const results = await Promise.allSettled([setReimbursee(ORG, id, { personId: 1 }, FINANCE), setReimbursee(ORG, id, { personId: 1 }, principal(4, { isFinance: true }))]);

    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(results.find((r) => r.status === "rejected")).toMatchObject({ reason: { status: 409 } });
    expect(await db.expenseAuditLog.count({ where: { expenseId: id, action: "reimbursee_set" } })).toBe(1);
  });

  it("a reimbursee that came with the receipt was named by its submitter, who never signs as Treasurer", async () => {
    bindPorts({ signoff: directory({ approvers: { 100: [2] }, finance: [1, 3], board: [5] }) });
    const id = await seedExpense({ state: "qb_pending", needsReimbursement: true, reimburseePersonId: 7 });
    const li = await seedLineItem(id, { partNumber: null, manualQbAccount: "5000" });
    await seedApproval(id, li, { budgetOwnerId: 100, status: "approved" });

    await expect(signLine(principal(1, { isFinance: true }), li, "TREASURER")).rejects.toMatchObject(refused(/signer is the submitter/));
    await signLine(FINANCE, li, "TREASURER");
  });

  it("the outbox commits with the reimbursee the seats were signed for", async () => {
    const id = await seedExpense({ state: "qb_pending", needsReimbursement: true, reimburseePersonId: 9 });
    const li = await seedLineItem(id, { partNumber: null, manualQbAccount: "5000" });
    await seedApproval(id, li, { budgetOwnerId: 100, status: "approved" });
    await signAllLines(id);

    await checkAndProcessExpense(ORG, id);

    expect(await db.expenseEvent.count({ where: { expenseId: id } })).toBe(1);
    expect(await db.expense.findUniqueOrThrow({ where: { id } })).toMatchObject({ needsReimbursement: true, reimburseePersonId: 9 });
  });
});

describeDb("whoever named the reimbursee and the Treasurer seat", () => {
  // With capital review off, an approved expense goes straight to QuickBooks.
  beforeEach(() => seedOrgSettings({ capitalReviewEnabled: false }));

  // Submitter 1 · bucket approver 2 · FINANCE 3, who names reimbursee 7 · FINANCE 4 · Board 5 and 6
  const PEOPLE = { approvers: { 100: [2] }, finance: [3, 4], board: [5, 6] };
  type People = Parameters<typeof directory>[0];
  const bind = (over: People = {}) => bindPorts({ signoff: directory({ ...PEOPLE, ...over }) });
  const outboxRows = (expenseId: string) => db.expenseEvent.count({ where: { expenseId } });

  /** A one-line reimbursement whose reimbursee FINANCE 3 has just named. */
  async function named(over: People = {}) {
    bind(over);
    const id = await seedExpense({ state: "owner_approval", needsReimbursement: true });
    await db.expense.update({ where: { id }, data: { reimbursementFor: "Pat" } });
    const li = await seedLineItem(id, { partNumber: null, manualQbAccount: "5000" });
    const approvalId = await seedApproval(id, li, { budgetOwnerId: 100 });
    await setReimbursee(ORG, id, { personId: 7 }, FINANCE);
    return { id, li, approvalId };
  }
  const confirmAs = (id: string, signerId: number, reason: string | null = null) => submitterConfirmations.confirm(id, 7, { id: signerId, name: null }, reason);

  it("the namer signs as Treasurer once the reimbursee confirms and an approver approves, and the expense is signed off", async () => {
    const { id, li, approvalId } = await named();
    await expect(signLine(FINANCE, li, "TREASURER")).rejects.toMatchObject(refused(/not approved yet/));
    await confirmAs(id, 7);
    await approveLine(principal(2), id, approvalId);
    expect((await signaturesWaiting(FINANCE)).map((w) => [w.expense.id, w.toSign])).toEqual([[id, [li]]]);
    expect(await outboxRows(id)).toBe(0);

    await signLine(FINANCE, li, "TREASURER");

    expect(await seatsOf(li)).toEqual([["SUBMITTER", 7], ["TREASURER", 3]]);
    expect(await signaturesWaiting(FINANCE)).toEqual([]);
    expect(await outboxRows(id)).toBe(1);
    expect(await db.expense.findUniqueOrThrow({ where: { id } })).toMatchObject({ reimburseePersonId: 7, reimbursementFor: "Pat" });
    expect(await db.expenseAuditLog.findMany({ where: { expenseId: id, action: "reimbursee_set" } })).toMatchObject([{ userId: 3, valueAfter: "7" }]);
  });

  it("as the only FINANCE holder, the namer signs and no Board member stands in", async () => {
    const { id, li, approvalId } = await named({ finance: [3] });
    await confirmAs(id, 7);
    await approveLine(principal(2), id, approvalId);

    await expect(signLine(BOARD, li, "TREASURER")).rejects.toMatchObject(refused(/does not hold FINANCE/));
    await signLine(FINANCE, li, "TREASURER");
  });

  it("a Board member who named the reimbursee while holding FINANCE stands in as Treasurer when no FINANCE holder can sign", async () => {
    const { id, li, approvalId } = await named({ board: [3, 5] });
    bind({ finance: [], board: [3, 5] });
    await confirmAs(id, 7);
    await approveLine(principal(2), id, approvalId);
    const namer = principal(3, { isBoard: true });
    expect((await signaturesWaiting(namer)).map((w) => [w.toSign, w.board])).toEqual([[[], [li]]]);

    await signLine(namer, li, "TREASURER");
    expect(await seatsOf(li)).toEqual([["SUBMITTER", 7], ["TREASURER", 3]]);
  });

  it("a reimbursee who is not a member still needs a Board signature after the namer signs, from someone who signed no other step", async () => {
    const { id, li, approvalId } = await named({ nonMembers: [7], board: [3, 5, 6] });
    await confirmAs(id, 5, "no email address");
    await approveLine(principal(2), id, approvalId);
    await signLine(FINANCE, li, "TREASURER");
    expect(await outboxRows(id)).toBe(0);

    await expect(signLine(principal(3, { isFinance: true, isBoard: true }), li, "BOARD")).rejects.toMatchObject(refused(/another seat/));
    await expect(signLine(BOARD, li, "BOARD")).rejects.toMatchObject(refused(/another seat/));
    await signLine(principal(6, { isBoard: true }), li, "BOARD");
    expect(await outboxRows(id)).toBe(1);
  });

  it("a namer who approved the line does not sign as Treasurer; another FINANCE holder does", async () => {
    const { id, li, approvalId } = await named({ approvers: { 100: [3] } });
    await confirmAs(id, 7);
    await approveLine(FINANCE, id, approvalId);

    await expect(signLine(FINANCE, li, "TREASURER")).rejects.toMatchObject(refused(/approved the line/));
    await signLine(principal(4, { isFinance: true }), li, "TREASURER");
  });

  it.each([
    { who: "the reimbursee", over: { households: [[3, 7]] }, reason: /in their household/ },
    { who: "the submitter", over: { households: [[1, 3]] }, reason: /in their household/ },
    { who: "the bucket owner", over: { owners: { 100: 2 }, households: [[2, 3]] }, reason: /bucket owner or their household/ },
  ])("a namer who shares a household with $who does not sign as Treasurer; another FINANCE holder does", async ({ over, reason }) => {
    const { id, li, approvalId } = await named();
    // Naming is refused to a party's household, so they join it afterwards.
    bind(over);
    await confirmAs(id, 7);
    await approveLine(principal(2), id, approvalId);

    await expect(signLine(FINANCE, li, "TREASURER")).rejects.toMatchObject(refused(reason));
    await signLine(principal(4, { isFinance: true }), li, "TREASURER");
  });
});

describeDb("flags are checked off independently", () => {
  it("a party to the expense, or their household, cannot check off its flags", async () => {
    bindPorts({ signoff: directory({ households: [[1, 6]] }) });
    const id = await seedExpense({ submitterId: 1 });
    await raiseFlag(id, "QB_DRIFT", "amount");
    const flag = (await db.expenseFlag.findFirst({ where: { expenseId: id } }))!;

    await expect(checkOffFlag(principal(1, { isFinance: true }), flag.id, "seen", flag)).rejects.toMatchObject({ status: 403 });
    await expect(checkOffFlag(principal(6, { isFinance: true }), flag.id, "seen", flag)).rejects.toMatchObject({ status: 403 });
    await checkOffFlag(FINANCE, flag.id, "seen", flag);
  });
});

describeDb("threshold changes", () => {
  it("FINANCE tightens and loosens within policy; past policy, or raising a capital threshold, is the Board's", async () => {
    await expect(updateExpenseSettings(ORG, { boardReviewTotalCents: 250_000 }, FINANCE)).rejects.toMatchObject({ status: 403 });
    await updateExpenseSettings(ORG, { boardReviewTotalCents: 100_000 }, FINANCE);
    await updateExpenseSettings(ORG, { boardReviewTotalCents: 200_000 }, FINANCE);
    await updateExpenseSettings(ORG, { boardReviewTotalCents: 250_000 }, BOARD);

    await expect(updateExpenseSettings(ORG, { capitalTotalThresholdCents: 500_000 }, FINANCE)).rejects.toMatchObject({ status: 403 });
    await updateExpenseSettings(ORG, { capitalTotalThresholdCents: 500_000 }, BOARD);
    await updateExpenseSettings(ORG, { capitalTotalThresholdCents: 0 }, FINANCE);

    await expect(updateExpenseSettings(ORG, { boardReviewTotalCents: 100_000_001 }, BOARD)).rejects.toThrow();
    const changes = await db.expenseOrgSettingsChange.count({ where: { orgId: ORG } });
    expect(changes).toBe(5);
  });

  it("only the Board changes the Everyday limits, lowering included", async () => {
    await expect(updateExpenseSettings(ORG, { everydayTotalLimitCents: 40_000 }, FINANCE)).rejects.toMatchObject({ status: 403 });
    await expect(updateExpenseSettings(ORG, { everydayItemLimitCents: 30_000 }, FINANCE)).rejects.toMatchObject({ status: 403 });
    await updateExpenseSettings(ORG, { everydayTotalLimitCents: 50_000, boardReviewTotalCents: 100_000 }, FINANCE);
    await updateExpenseSettings(ORG, { everydayTotalLimitCents: 40_000, everydayItemLimitCents: 30_000 }, BOARD);
    expect(await db.expenseOrgSettingsChange.count({ where: { orgId: ORG } })).toBe(2);
  });
});
