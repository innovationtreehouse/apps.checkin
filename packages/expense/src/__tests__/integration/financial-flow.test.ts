/**
 * Financial-flow auto-transitions against the real database.
 *
 * These functions decide when an expense advances stages based on approval and
 * threshold state. checkAndProcessExpense (the QB side-effect at qb_pending) is
 * stubbed here so the tests isolate the transition logic; the QB pipeline has
 * its own integration test.
 */
import { it, expect, vi, beforeEach } from "vitest";
import { describeDb } from "../helpers/db";
import { db } from "../../db";
import {
  seedExpense,
  seedLineItem,
  seedApproval,
  seedOrgSettings,
  seedPartOwner,
  bindPorts,
  directory,
  principal,
  ORG,
} from "../helpers/seed";
import { expenseReasons } from "../../services/reasonService";

const checkAndProcessExpense = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../../lib/expense-qb-processor", () => ({ checkAndProcessExpense }));

import {
  initFinancialFlow,
  checkOwnershipAutoTransition,
  checkApprovalAutoTransition,
} from "../../lib/financial-flow";

const ACTOR = { userId: 1, username: "finance" };

async function stateOf(id: string): Promise<string> {
  const row = await db.expense.findFirst({ where: { id } });
  return row!.state;
}

beforeEach(() => checkAndProcessExpense.mockClear());

describeDb("initFinancialFlow", () => {
  it("goes to owner_approval when every line item resolves an owner", async () => {
    const id = await seedExpense({ state: "pending" });
    await seedLineItem(id, { gtin13: "0000000000017" });
    await seedPartOwner({ gtin13: "0000000000017", budgetOwnerId: 100 });

    await initFinancialFlow(id, ORG);

    expect(await stateOf(id)).toBe("owner_approval");
  });

  it("sends a non-inventory line to assign_ownership even when its GTIN has a mapped owner", async () => {
    const id = await seedExpense({ state: "pending" });
    await seedLineItem(id, { gtin13: "0000000000017", nonInventory: true });
    await seedPartOwner({ gtin13: "0000000000017", budgetOwnerId: 100 });

    await initFinancialFlow(id, ORG);

    expect(await stateOf(id)).toBe("assign_ownership");
    expect(await db.lineItemOwnerApproval.findMany({ where: { expenseId: id } })).toMatchObject([{ budgetOwnerId: null, status: "pending" }]);
  });

  it("goes to assign_ownership when an owner cannot be resolved", async () => {
    const id = await seedExpense({ state: "pending" });
    await seedLineItem(id, { gtin13: "0000000000024" }); // no part-owner row

    await initFinancialFlow(id, ORG);

    expect(await stateOf(id)).toBe("assign_ownership");
  });

  it.each([999, 12345])("leaves a line mapped to bucket %i (archived or unlisted) for FINANCE to assign", async (budgetOwnerId) => {
    const id = await seedExpense({ state: "pending" });
    await seedLineItem(id, { gtin13: "0000000000017" });
    await seedPartOwner({ gtin13: "0000000000017", budgetOwnerId });

    await initFinancialFlow(id, ORG);

    expect(await stateOf(id)).toBe("assign_ownership");
    const [approval] = await db.lineItemOwnerApproval.findMany({ where: { expenseId: id } });
    expect(approval).toMatchObject({ budgetOwnerId: null, status: "pending" });
  });

  it("the system approves a card-charge line whose bucket is org-level, naming no approver", async () => {
    bindPorts({ signoff: directory({ orgLevel: [7] }) });
    const id = await seedExpense({ state: "pending" });
    await seedLineItem(id, { gtin13: "0000000000017" });
    await seedPartOwner({ gtin13: "0000000000017", budgetOwnerId: 7 });

    await initFinancialFlow(id, ORG);

    const [approval] = await db.lineItemOwnerApproval.findMany({ where: { expenseId: id } });
    expect(approval).toMatchObject({ budgetOwnerId: 7, status: "approved", decidedByUserId: null });
    expect(await stateOf(id)).toBe("owner_approval");
  });

  it("backfill pre-approves every line without attributing it to the payload's submitter", async () => {
    const id = await seedExpense({ state: "pending", submitterId: 77 });
    await seedLineItem(id);

    await initFinancialFlow(id, ORG, true);

    const [approval] = await db.lineItemOwnerApproval.findMany({ where: { expenseId: id } });
    expect(approval).toMatchObject({ status: "approved", decidedByUserId: null });
    expect(await stateOf(id)).toBe("owner_approval");
  });
});

describeDb("checkOwnershipAutoTransition", () => {
  it("advances to owner_approval once all owners are assigned and none unknown", async () => {
    const id = await seedExpense({ state: "assign_ownership" });
    const li = await seedLineItem(id);
    await seedApproval(id, li, { budgetOwnerId: 5, status: "pending" });

    await checkOwnershipAutoTransition(id, ACTOR);

    expect(await stateOf(id)).toBe("owner_approval");
  });

  it("stays in assign_ownership while an owner is still missing", async () => {
    const id = await seedExpense({ state: "assign_ownership" });
    const li = await seedLineItem(id);
    await seedApproval(id, li, { budgetOwnerId: null, status: "pending" });

    await checkOwnershipAutoTransition(id, ACTOR);

    expect(await stateOf(id)).toBe("assign_ownership");
  });
});

describeDb("checkApprovalAutoTransition", () => {
  beforeEach(() => seedOrgSettings({ capitalTotalThresholdCents: 5000, capitalLineItemThresholdCents: 2500 }));

  it("does nothing until every approval is terminal", async () => {
    const id = await seedExpense({ state: "owner_approval", receiptTotalCents: 100 });
    const li = await seedLineItem(id, { unitPriceCents: 100 });
    await seedApproval(id, li, { budgetOwnerId: 5, status: "pending" });

    await checkApprovalAutoTransition(id, ACTOR);

    expect(await stateOf(id)).toBe("owner_approval");
    expect(checkAndProcessExpense).not.toHaveBeenCalled();
  });

  it("routes a non-capital expense to qb_pending and kicks off QB processing", async () => {
    const id = await seedExpense({ state: "owner_approval", receiptTotalCents: 100 });
    const li = await seedLineItem(id, { unitPriceCents: 100 });
    await seedApproval(id, li, { budgetOwnerId: 5, status: "approved" });

    await checkApprovalAutoTransition(id, ACTOR);

    expect(await stateOf(id)).toBe("qb_pending");
    expect(checkAndProcessExpense).toHaveBeenCalledOnce();
  });

  it("routes to capital_review when the receipt total is at the threshold", async () => {
    const id = await seedExpense({ state: "owner_approval", receiptTotalCents: 5000 });
    const li = await seedLineItem(id, { unitPriceCents: 100 });
    await seedApproval(id, li, { budgetOwnerId: 5, status: "approved" });

    await checkApprovalAutoTransition(id, ACTOR);

    expect(await stateOf(id)).toBe("capital_review");
    expect(checkAndProcessExpense).not.toHaveBeenCalled();
  });

  it("routes to the rejected terminal state when an approval is rejected and does NOT kick off QB", async () => {
    const id = await seedExpense({ state: "owner_approval", receiptTotalCents: 100 });
    const li = await seedLineItem(id, { unitPriceCents: 100 });
    await seedApproval(id, li, { budgetOwnerId: 5, status: "rejected" });

    await checkApprovalAutoTransition(id, ACTOR);

    expect(await stateOf(id)).toBe("rejected");
    expect(checkAndProcessExpense).not.toHaveBeenCalled();
  });

  it("one rejected line refuses the whole expense even when other lines are approved", async () => {
    const id = await seedExpense({ state: "owner_approval", receiptTotalCents: 200 });
    const li1 = await seedLineItem(id, { unitPriceCents: 100 });
    const li2 = await seedLineItem(id, { unitPriceCents: 100 });
    await seedApproval(id, li1, { budgetOwnerId: 5, status: "approved" });
    await seedApproval(id, li2, { budgetOwnerId: 5, status: "rejected" });

    await checkApprovalAutoTransition(id, ACTOR);

    expect(await stateOf(id)).toBe("rejected");
    expect(checkAndProcessExpense).not.toHaveBeenCalled();
  });

  it("a rejected line refuses even a capital expense (no capital_review)", async () => {
    const id = await seedExpense({ state: "owner_approval", receiptTotalCents: 6000 });
    const li = await seedLineItem(id, { unitPriceCents: 100 });
    await seedApproval(id, li, { budgetOwnerId: 5, status: "rejected" });

    await checkApprovalAutoTransition(id, ACTOR);

    expect(await stateOf(id)).toBe("rejected");
    expect(checkAndProcessExpense).not.toHaveBeenCalled();
  });

  it("routes to capital_review when a single line item's unit cost is at the line threshold", async () => {
    const id = await seedExpense({ state: "owner_approval", receiptTotalCents: 100 });
    const li = await seedLineItem(id, { unitPriceCents: 2500, totalPriceCents: 2500 });
    await seedApproval(id, li, { budgetOwnerId: 5, status: "approved" });

    await checkApprovalAutoTransition(id, ACTOR);

    expect(await stateOf(id)).toBe("capital_review");
  });

  it("waits while a finance-assigned line has no approval from its new bucket", async () => {
    const id = await seedExpense({ state: "owner_approval" });
    await seedApproval(id, await seedLineItem(id), { budgetOwnerId: 5, status: "approved" });
    await seedApproval(id, await seedLineItem(id), { budgetOwnerId: 6, status: "finance_assigned" });

    await checkApprovalAutoTransition(id, ACTOR);

    expect(await stateOf(id)).toBe("owner_approval");
  });
});

describeDb("checkApprovalAutoTransition — capital review switch", () => {
  const FINANCE = principal(3, { isFinance: true });

  async function approvedExpense(receiptTotalCents: number): Promise<string> {
    const id = await seedExpense({ state: "owner_approval", receiptTotalCents });
    await seedApproval(id, await seedLineItem(id, { unitPriceCents: receiptTotalCents }), { budgetOwnerId: 5, status: "approved" });
    return id;
  }

  it("sends nothing to capital review while it is off, whatever the thresholds", async () => {
    await seedOrgSettings({ capitalReviewEnabled: false, capitalTotalThresholdCents: 0, capitalLineItemThresholdCents: 0 });
    const id = await approvedExpense(1_000_000);

    await checkApprovalAutoTransition(id, ACTOR);

    expect(await stateOf(id)).toBe("qb_pending");
  });

  it("sends every expense to capital review while it is on with zero thresholds", async () => {
    await seedOrgSettings({ capitalReviewEnabled: true, capitalTotalThresholdCents: 0, capitalLineItemThresholdCents: 0 });
    const id = await approvedExpense(1);

    await checkApprovalAutoTransition(id, ACTOR);

    expect(await stateOf(id)).toBe("capital_review");
    expect(checkAndProcessExpense).not.toHaveBeenCalled();
  });

  it.each([
    ["no settings row", async () => {}],
    ["a row with thresholds unset", () => seedOrgSettings({ capitalTotalThresholdCents: null, capitalLineItemThresholdCents: null })],
  ])("holds the expense at capital_review with a thresholds alert for finance, with %s", async (_, seed) => {
    await seed();
    const id = await approvedExpense(1);

    await checkApprovalAutoTransition(id, ACTOR);

    expect(await stateOf(id)).toBe("capital_review");
    expect(checkAndProcessExpense).not.toHaveBeenCalled();
    expect((await expenseReasons(FINANCE, id)).filter((r) => r.code.startsWith("CAPITAL")).map((r) => [r.code, r.actionable])).toEqual([
      ["CAPITAL_REVIEW", true],
      ["CAPITAL_THRESHOLDS_UNSET", true],
    ]);
  });
});
