/** The flow status page's expense counts: raw org-wide totals per state. */
import { expect, it } from "vitest";
import { db } from "../../db";
import { OUTBOX_HOLD_FIELDS, outboxHolds } from "../../lib/signoff-facts";
import { expenseStateCounts } from "../../services/stateCounts";
import { describeDb } from "../helpers/db";
import { bindPorts, directory, seedApproval, seedExpense, seedLineItem, signAllLines } from "../helpers/seed";

const countOf = (states: { state: string; count: number }[], state: string) => states.find((s) => s.state === state)?.count;

/** A qb_pending expense with one line approved in `bucket` (100 org-level, 200 a program's) and every seat signed. */
async function signedPending(opts: { reimbursement?: boolean; receiptTotalCents?: number; bucket?: number; taxCents?: number } = {}): Promise<string> {
  const total = opts.receiptTotalCents ?? 100;
  const id = await seedExpense({
    state: "qb_pending",
    needsReimbursement: opts.reimbursement,
    reimburseePersonId: opts.reimbursement ? 1 : undefined,
    receiptTotalCents: total,
    taxCents: opts.taxCents,
  });
  const li = await seedLineItem(id, { partNumber: null, manualQbAccount: "5000", unitPriceCents: total, totalPriceCents: total });
  await seedApproval(id, li, { budgetOwnerId: opts.bucket ?? 100, status: "approved" });
  await signAllLines(id);
  return id;
}

const unsign = (expenseId: string, seat: string) => db.expenseLineSignoff.deleteMany({ where: { expenseId, seat } });

/** The expense's line holds as the counts read them. */
async function lineHoldsOf(id: string) {
  const e = await db.expense.findUniqueOrThrow({ where: { id }, select: OUTBOX_HOLD_FIELDS });
  return (await outboxHolds(db, [e], { readOnly: true })).get(id)!;
}

describeDb("expenseStateCounts", () => {
  it("is zero in every state for an org with no expenses", async () => {
    const states = await expenseStateCounts();
    expect(states.length).toBeGreaterThan(0);
    expect(states.every((s) => s.count === 0)).toBe(true);
  });

  it("counts this org's expenses per state", async () => {
    await seedExpense({ state: "qb_pending" });
    await seedExpense({ state: "qb_pending" });
    await seedExpense({ state: "qb_error" });
    await seedExpense({ state: "qb_pending", orgId: "org-2" });
    const states = await expenseStateCounts();
    expect(countOf(states, "qb_pending")).toBe(2);
    expect(countOf(states, "qb_error")).toBe(1);
    expect(countOf(states, "qb_complete")).toBe(0);
  });

  it("counts a qb_pending expense the outbox holds as Awaiting sign-off, not Ready to post", async () => {
    await seedExpense({ state: "qb_pending" });
    await seedExpense({ state: "qb_pending", needsReimbursement: true });
    const states = await expenseStateCounts();
    expect(countOf(states, "awaiting_signoff")).toBe(1);
    expect(countOf(states, "qb_pending")).toBe(1);
  });

  it.each([
    ["an unsigned submitter seat", "SUBMITTER", async () => {
      const id = await signedPending({ reimbursement: true });
      await unsign(id, "SUBMITTER");
      return id;
    }],
    ["an unsigned Treasurer seat", "TREASURER", async () => {
      const id = await signedPending();
      await unsign(id, "TREASURER");
      return id;
    }],
    ["an unsigned Board seat", "BOARD", async () => {
      const id = await signedPending({ reimbursement: true });
      await unsign(id, "BOARD");
      return id;
    }],
    ["the Board's approval", "BOARD_APPROVAL", async () => {
      const id = await signedPending({ receiptTotalCents: 200_000, bucket: 200 });
      await db.expense.update({ where: { id }, data: { boardAuthorization: null } });
      return id;
    }],
    ["tax waiting on finance", "TAX", async () => {
      const id = await signedPending({ taxCents: 500, receiptTotalCents: 1500 });
      await db.expenseReceiptReview.create({ data: { expenseId: id, taxReviewRequired: true, reasons: [] } });
      return id;
    }],
  ] as const)("counts a qb_pending expense held by %s as Awaiting sign-off, and an unheld one as Ready to post", async (_name, hold, seed) => {
    bindPorts({ signoff: directory({ approvers: { 200: [2] }, orgLevel: [100], finance: [3, 4], board: [5], nonMembers: [1] }) });
    const held = await seed();
    await signedPending();
    const holds = await lineHoldsOf(held);
    if (hold === "TAX") expect(holds).toMatchObject({ taxWaits: true, lines: [] });
    else expect(holds.lines).toEqual([hold]);
    const states = await expenseStateCounts();
    expect(countOf(states, "awaiting_signoff")).toBe(1);
    expect(countOf(states, "qb_pending")).toBe(1);
  });
});
