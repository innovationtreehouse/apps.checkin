/**
 * Outcome emails: the notice each final transition owes, the hand-over to the host's email outbox
 * right after commit, and the daily sweep of notices still owed, against the real database.
 */
import { it, expect, vi, beforeEach } from "vitest";
import { describeDb } from "../helpers/db";
import { db } from "../../db";
import { bindPorts, directory, principal, seedAccountMapping, seedApproval, seedExpense, seedLineItem, seedSubmitterSeat, signAllLines, ORG } from "../helpers/seed";
import type { OutcomeMail } from "../../contract";
import { raiseException, rejectException, approveLine } from "../../services/approvalService";
import { advanceWorkflow, advanceWorkflowInTx } from "../../lib/workflow-engine";
import { oweOutcomeNotice, sweepOutcomeNotices } from "../../lib/outcome-notices";
import { retryStuckItem, stuckItems } from "../../stuckItems";
import { checkAndProcessExpense } from "../../lib/expense-qb-processor";
import { SYSTEM_ACTOR } from "../../lib/system-actor";
import { detail } from "../../routes/expenses";

const LEADER = principal(2);
const FINANCE = principal(3, { isFinance: true });
const UPLOADER = 1;
const REIMBURSEE = 8;

const send = vi.fn<OutcomeMail["post"]>();
const notices = (expenseId: string) => db.expenseOutcomeNotice.findMany({ where: { expenseId } });
const noticeOnDetail = async (id: string, viewer = FINANCE) =>
  (await detail({ req: new Request("http://test"), params: { id }, principal: viewer })).ExpenseOutcomeNoticeView;
const sentTo = () => send.mock.calls.map(([n, to]) => [n.receiptId, n.outcome, to]);

beforeEach(() => {
  send.mockReset().mockResolvedValue(undefined);
  bindPorts({ outcomeMail: { post: send }, signoff: directory({ approvers: { 100: [2] } }) });
});

async function reimbursementInApproval() {
  const id = await seedExpense({ state: "owner_approval", needsReimbursement: true, reimburseePersonId: REIMBURSEE, submitterId: UPLOADER });
  await db.expense.update({ where: { id }, data: { receiptDate: "2026-10-02" } });
  const li = await seedLineItem(id, { gtin13: "0000000000017" });
  return { id, li, approvalId: await seedApproval(id, li, { budgetOwnerId: 100 }) };
}

async function inQbPending(opts: { needsReimbursement: boolean; backfill?: boolean }) {
  return seedExpense({
    state: "qb_pending",
    needsReimbursement: opts.needsReimbursement,
    backfill: opts.backfill ?? false,
    reimburseePersonId: opts.needsReimbursement ? REIMBURSEE : undefined,
    submitterId: UPLOADER,
  });
}

const complete = (expenseId: string) =>
  advanceWorkflow({ db, expenseId, orgId: ORG, currentState: "qb_pending", event: "qbComplete", actor: SYSTEM_ACTOR, action: "qb_event_emitted" });

describeDb("outcome notices: written by the final transitions only", () => {
  it("an approver's exception owes nothing; FINANCE's rejection of it emails the uploader and the reimbursee once each", async () => {
    const { id, approvalId } = await reimbursementInApproval();

    await raiseException(LEADER, id, approvalId, "not ours");
    expect(await notices(id)).toEqual([]);
    expect(send).not.toHaveBeenCalled();

    await rejectException(FINANCE, id, approvalId, "refusing this charge");
    const [row] = await notices(id);
    expect(row).toMatchObject({ event: "expense_line_rejected", orgId: ORG, firstFailedAt: null });
    expect(row.doneAt).not.toBeNull();
    expect(send.mock.calls.map(([, , key]) => key)).toEqual([`expense-outcome-${id}-expense_line_rejected-uploader`, `expense-outcome-${id}-expense_line_rejected-reimbursee`]);
    expect(sentTo()).toEqual([[id, "expense_line_rejected", "uploader"], [id, "expense_line_rejected", "reimbursee"]]);
    expect(send.mock.calls[0][0]).toEqual({
      receiptId: id, outcome: "expense_line_rejected", uploaderPersonId: UPLOADER, reimburseePersonId: REIMBURSEE, retailer: "Acme", receiptDate: "2026-10-02",
    });
  });

  it("an approval that sends the expense on to QuickBooks owes nothing", async () => {
    const { id, li, approvalId } = await reimbursementInApproval();
    await seedSubmitterSeat(li, REIMBURSEE);
    await approveLine(LEADER, id, approvalId);
    expect((await db.expense.findUniqueOrThrow({ where: { id } })).state).not.toBe("rejected");
    expect(await notices(id)).toEqual([]);
  });

  it("a reimbursement sent to the books emails both; the uploader is emailed once when they are the person reimbursed", async () => {
    const id = await inQbPending({ needsReimbursement: true });
    await complete(id);
    expect(sentTo()).toEqual([[id, "reimbursement_complete", "uploader"], [id, "reimbursement_complete", "reimbursee"]]);

    send.mockClear();
    const own = await seedExpense({ state: "qb_pending", needsReimbursement: true, reimburseePersonId: UPLOADER, submitterId: UPLOADER });
    await complete(own);
    expect(sentTo()).toEqual([[own, "reimbursement_complete", "uploader"]]);
  });

  it("a card charge sent to the books is recorded as owing nothing and emails no one", async () => {
    const id = await inQbPending({ needsReimbursement: false });
    await complete(id);
    const [row] = await notices(id);
    expect(row).toMatchObject({ event: "reimbursement_complete" });
    expect(row.doneAt).not.toBeNull();
    expect(send).not.toHaveBeenCalled();
    expect(await sweepOutcomeNotices()).toEqual({ handedOver: 0, failed: 0 });
  });

  it("a backfill lands in qb_skipped and owes nothing", async () => {
    const id = await inQbPending({ needsReimbursement: true, backfill: true });
    await checkAndProcessExpense(ORG, id);
    expect((await db.expense.findUniqueOrThrow({ where: { id } })).state).toBe("qb_skipped");
    expect(await notices(id)).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });

  it("the QuickBooks drain's completion emails the reimbursement right after it commits", async () => {
    const id = await inQbPending({ needsReimbursement: true });
    const li = await seedLineItem(id, { partNumber: "PN-1" });
    bindPorts({
      outcomeMail: { post: send },
      catalog: {
        listCategories: async () => [{ id: 1, name: "Hardware", letter: "H" }],
        listSubcategories: async () => [{ id: 10, name: "Cables", number: 1, categoryId: 1 }],
        lookupItems: async () => [{ index: li, gtin13: "0000000000017", conversionVersion: 1 }],
        getItem: async (gtin13: string) => ({ gtin13, categoryId: 1, subcategoryId: 10 }),
        getActiveItem: async () => null,
        getItemNames: async () => [],
      },
    });
    await seedAccountMapping({ qbAccount: "4000" });
    await signAllLines(id);

    await checkAndProcessExpense(ORG, id);

    expect((await db.expense.findUniqueOrThrow({ where: { id } })).state).toBe("qb_complete");
    expect(sentTo()).toEqual([[id, "reimbursement_complete", "uploader"], [id, "reimbursement_complete", "reimbursee"]]);
  });

  it("a replayed notice writes no second row", async () => {
    const id = await inQbPending({ needsReimbursement: true });
    await db.$transaction(async (tx) => {
      await oweOutcomeNotice(tx, id, "qb_complete");
      await oweOutcomeNotice(tx, id, "qb_complete");
    });
    await oweOutcomeNotice(db, id, "qb_complete");
    expect(await notices(id)).toHaveLength(1);
  });
});

describeDb("outcome notices: commit or roll back with the state change", () => {
  it("a transition that rolls back leaves no notice; one that commits leaves exactly one", async () => {
    const id = await inQbPending({ needsReimbursement: true });
    const rolledBack = db.$transaction(async (tx) => {
      await advanceWorkflowInTx(tx, { expenseId: id, orgId: ORG, currentState: "qb_pending", event: "qbComplete", actor: SYSTEM_ACTOR, action: "qb_event_emitted" });
      throw new Error("later write failed");
    });
    await expect(rolledBack).rejects.toThrow("later write failed");
    expect((await db.expense.findUniqueOrThrow({ where: { id } })).state).toBe("qb_pending");
    expect(await notices(id)).toEqual([]);

    await db.$transaction((tx) => advanceWorkflowInTx(tx, { expenseId: id, orgId: ORG, currentState: "qb_pending", event: "qbComplete", actor: SYSTEM_ACTOR, action: "qb_event_emitted" }));
    expect((await db.expense.findUniqueOrThrow({ where: { id } })).state).toBe("qb_complete");
    expect(await notices(id)).toHaveLength(1);
  });
});

describeDb("outcome notices: the sweep", () => {
  it("leaves notices owed while the mail out is unbound, then hands them over once bound", async () => {
    bindPorts({});
    const id = await inQbPending({ needsReimbursement: true });
    await complete(id);
    expect(await sweepOutcomeNotices()).toEqual({ handedOver: 0, failed: 0 });
    expect((await notices(id))[0].doneAt).toBeNull();

    bindPorts({ outcomeMail: { post: send } });
    expect(await sweepOutcomeNotices()).toEqual({ handedOver: 1, failed: 0 });
    expect((await notices(id))[0].doneAt).not.toBeNull();
    expect(await sweepOutcomeNotices()).toEqual({ handedOver: 0, failed: 0 });
  });

  it("a hand-over that fails leaves the notice stuck on the Problems list; the sweep skips it and Retry hands both copies over under the same keys", async () => {
    const id = await inQbPending({ needsReimbursement: true });
    send.mockImplementation(async (_n, to) => {
      if (to === "reimbursee") throw new Error("outbox down");
    });
    await complete(id);
    const [row] = await notices(id);
    expect(row).toMatchObject({ doneAt: null, claimedAt: null, failureReason: "Not handed to the email outbox: outbox down" });
    expect(row.firstFailedAt).not.toBeNull();
    expect(await stuckItems()).toEqual([{ id: String(row.id), step: "outcome email", href: `/expense/expenses/${id}`, failedAt: row.firstFailedAt }]);
    const reason = { failureReason: "Not handed to the email outbox: outbox down" };
    expect(await noticeOnDetail(id)).toEqual(reason);
    expect(await noticeOnDetail(id, principal(4, { isBoard: true }))).toEqual(reason);
    const keys = send.mock.calls.map(([, , key]) => key);

    send.mockReset().mockResolvedValue(undefined);
    expect(await sweepOutcomeNotices()).toEqual({ handedOver: 0, failed: 0 });
    expect(send).not.toHaveBeenCalled();

    await retryStuckItem({ id: String(row.id), step: "outcome email" }, SYSTEM_ACTOR);
    expect(send.mock.calls.map(([, , key]) => key)).toEqual([keys[0], `expense-outcome-${id}-reimbursement_complete-reimbursee`]);
    expect((await notices(id))[0].doneAt).not.toBeNull();
    expect(await stuckItems()).toEqual([]);
    expect(await noticeOnDetail(id)).toBeNull();
  });

  it("the sweep counts a hand-over that fails, and a Retry that fails again answers 409 and keeps the first failure time", async () => {
    bindPorts({});
    const id = await inQbPending({ needsReimbursement: true });
    await complete(id);
    send.mockRejectedValue(new Error("outbox down"));
    bindPorts({ outcomeMail: { post: send } });

    expect(await sweepOutcomeNotices()).toEqual({ handedOver: 0, failed: 1 });
    const [first] = await notices(id);

    await expect(retryStuckItem({ id: String(first.id), step: "outcome email" }, SYSTEM_ACTOR)).rejects.toMatchObject({ status: 409 });
    expect((await notices(id))[0]).toMatchObject({ doneAt: null, firstFailedAt: first.firstFailedAt });
    await expect(retryStuckItem({ id: "999999", step: "outcome email" }, SYSTEM_ACTOR)).rejects.toMatchObject({ status: 404 });
  });

  it("never hands over a notice a send outside the outbox claimed", async () => {
    bindPorts({});
    const id = await inQbPending({ needsReimbursement: true });
    await complete(id);
    await db.expenseOutcomeNotice.updateMany({ where: { expenseId: id }, data: { claimedAt: new Date() } });

    bindPorts({ outcomeMail: { post: send } });
    expect(await sweepOutcomeNotices()).toEqual({ handedOver: 0, failed: 0 });
    expect(send).not.toHaveBeenCalled();
  });
});
