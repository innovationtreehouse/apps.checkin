/**
 * The FINANCE and approver routes that move money or decide an account, called as the host calls
 * them: what each stores, what each refuses, and that a refusal leaves the rows as they were.
 */
import { beforeEach, expect, it } from "vitest";
import { describeDb } from "../helpers/db";
import { bindPorts, directory, principal, seedApproval, seedExpense, seedHold, seedLineItem, signAllLines, ORG } from "../helpers/seed";
import { db } from "../../db";
import { expenses, finance } from "../../routes";
import { inertQbReader, type ExpensePrincipal, type ExpenseRouteHandler, type QbTxn, type QbVendorClient } from "../../contract";
import { raiseFlag } from "../../services/flagService";

const FINANCE = principal(3, { isFinance: true });
const BOARD = principal(5, { isBoard: true });
/** Approves bucket 100 only; person 4 approves bucket 200. Person 1 submits every expense. */
const APPROVER = principal(2);
const OTHER_APPROVER = principal(4);
const GTIN = "4006381333931";

const people = directory({ approvers: { 100: [2], 200: [4] }, finance: [3], board: [5] });

function call(route: ExpenseRouteHandler, caller: ExpensePrincipal, params: Record<string, string>, body?: unknown, search = "") {
  const req = new Request(`http://test/api/expense${search}`, body === undefined ? {} : { method: "POST", body: JSON.stringify(body) });
  return route({ req, params, principal: caller });
}
const refused = (status: number) => ({ status });
const expenseRow = (id: string) => db.expense.findUniqueOrThrow({ where: { id } });
const approvalRow = (id: number) => db.lineItemOwnerApproval.findUniqueOrThrow({ where: { id } });

beforeEach(() => bindPorts({ signoff: people }));

describeDb("QuickBooks matching routes", () => {
  const purchase = (id: string): QbTxn => ({ id, txnDate: "2026-05-02", totalCents: 100, accountRef: "card-1", vendorRef: null });

  /** A signed 100-cent card charge dated 2026-05-01, with Purchases 42 and 43 of its amount in QuickBooks. */
  async function matchable(qbMatchState = "UNMATCHED") {
    bindPorts({
      signoff: people,
      quickbooks: {
        reader: { ...inertQbReader, purchasesBetween: async () => [purchase("42"), purchase("43")] },
        refs: { paymentAccountId: async () => "card-1", vendorIdFor: async () => null },
      },
    });
    const id = await seedExpense({ state: "qb_pending" });
    await db.expense.update({ where: { id }, data: { receiptDate: "2026-05-01", qbMatchState } });
    await seedLineItem(id);
    await signAllLines(id);
    return id;
  }
  const candidateIds = async (id: string) => ((await call(finance.candidates, FINANCE, { id })).ExpenseQbCandidateView as QbTxn[]).map((t) => t.id);

  it("an excluded entry is stored with its reason and is no longer offered", async () => {
    const id = await matchable();
    expect(await candidateIds(id)).toEqual(["42", "43"]);

    await call(finance.createQbExclusion, FINANCE, {}, { qbTxnEntity: "Purchase", qbTxnId: " 42 ", reason: " personal charge, repaid " });

    expect(await db.expenseQbMatchExclusion.findMany()).toEqual([
      expect.objectContaining({ orgId: ORG, qbTxnEntity: "Purchase", qbTxnId: "42", reason: "personal charge, repaid", excludedByUserId: 3 }),
    ]);
    expect(await candidateIds(id)).toEqual(["43"]);
    await expect(call(finance.createQbExclusion, FINANCE, {}, { qbTxnEntity: "Purchase", qbTxnId: "42", reason: "again" })).rejects.toMatchObject(refused(409));
  });

  it("an exclusion is refused for anyone but finance, for another kind of entry, and with no reason", async () => {
    const good = { qbTxnEntity: "Purchase", qbTxnId: "42", reason: "personal charge" };
    await expect(call(finance.createQbExclusion, BOARD, {}, good)).rejects.toMatchObject(refused(403));
    await expect(call(finance.createQbExclusion, FINANCE, {}, { ...good, qbTxnEntity: "JournalEntry" })).rejects.toMatchObject(refused(400));
    await expect(call(finance.createQbExclusion, FINANCE, {}, { ...good, reason: "  " })).rejects.toMatchObject(refused(400));
    expect(await db.expenseQbMatchExclusion.count()).toBe(0);
  });

  it("finance links the entry they picked; anyone else is refused and links nothing", async () => {
    const id = await matchable();
    await expect(call(finance.candidates, BOARD, { id })).rejects.toMatchObject(refused(403));
    await expect(call(finance.match, BOARD, { id }, { qbTxnId: "43" })).rejects.toMatchObject(refused(403));
    expect((await expenseRow(id)).qbTxnId).toBeNull();

    await call(finance.match, FINANCE, { id }, { qbTxnId: " 43 " });
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "MATCHED", qbTxnId: "43", qbTxnEntity: "Purchase" });
  });

  it("finance skips an unbooked expense with a basis and a reason, and only with both", async () => {
    const id = await matchable("UNBOOKED");
    for (const body of [
      { action: "skip", basis: "not_to_book", reason: "  " },
      { action: "skip", basis: "not_to_book" },
      { action: "skip", reason: "ok" },
      { action: "skip", basis: "other", reason: "ok" },
      { action: "book", basis: "not_to_book", reason: "please" },
      { action: "skip", basis: "not_to_book", reason: "ok", force: true },
    ]) {
      await expect(call(finance.qbResolve, FINANCE, { id }, body)).rejects.toMatchObject(refused(400));
    }
    await expect(call(finance.qbResolve, BOARD, { id }, { action: "skip", basis: "not_to_book", reason: "paid in cash" })).rejects.toMatchObject(refused(403));
    expect((await expenseRow(id)).qbMatchState).toBe("UNBOOKED");

    await call(finance.qbResolve, FINANCE, { id }, { action: "skip", basis: "not_to_book", reason: " paid in cash " });
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "SKIPPED", qbTxnId: null });
    expect(await db.expenseAuditLog.findFirst({ where: { expenseId: id, action: "qb_skipped" } })).toMatchObject({ userId: 3, valueBefore: "UNBOOKED", valueAfter: "SKIPPED:not_to_book", notes: "paid in cash" });
  });
});

describeDb("holds, reviews and settings routes", () => {
  it("a held expense goes to the outbox once, on the account finance set, when finance resubmits it", async () => {
    const id = await seedExpense({ state: "qb_on_hold" });
    const lineItemId = await seedLineItem(id);
    await seedHold(id, lineItemId, "NO_PART_NUMBER");
    await signAllLines(id);
    await call(finance.holdLineAccount, FINANCE, { expenseId: id, lineItemId: String(lineItemId) }, { qbAccount: "5000" });

    await expect(call(finance.holdResubmit, BOARD, { expenseId: id })).rejects.toMatchObject(refused(403));
    expect(await db.expenseEvent.count({ where: { expenseId: id } })).toBe(0);
    expect((await expenseRow(id)).stage).toBe("qb_on_hold");

    await call(finance.holdResubmit, FINANCE, { expenseId: id });
    expect((await expenseRow(id)).stage).toBe("qb_complete");
    expect(await db.expenseEvent.count({ where: { expenseId: id } })).toBe(1);
    expect((await db.expenseLineItem.findUniqueOrThrow({ where: { id: lineItemId } })).resolvedQbAccount).toBe("5000");
    expect((await db.expenseHold.findFirstOrThrow({ where: { expenseId: id } })).status).toBe("RESOLVED");
  });

  it("a review is checked off only as it was shown, with what finance did", async () => {
    const id = await seedExpense({ state: "qb_complete" });
    await raiseFlag(id, "QB_DUPLICATE_TO_VOID", "void Purchase 9", db, '["Purchase:9"]');
    const [flag] = (await call(finance.flags, FINANCE, {})).ExpenseFlag as { id: number; detail: string; observed: string }[];
    expect((await call(finance.flags, BOARD, {})).ExpenseFlag).toEqual([]);
    const params = { id: String(flag.id) };
    const shown = { detail: flag.detail, observed: flag.observed };

    await expect(call(finance.checkOff, FINANCE, params, { notes: "voided 9" })).rejects.toMatchObject(refused(400));
    await expect(call(finance.checkOff, FINANCE, params, { notes: "  ", shown })).rejects.toMatchObject(refused(400));
    await expect(call(finance.checkOff, FINANCE, params, { notes: "voided 9", shown: { ...shown, detail: "void Purchase 8" } })).rejects.toMatchObject(refused(409));
    expect((await db.expenseFlag.findUniqueOrThrow({ where: { id: flag.id } })).checkedOffAt).toBeNull();

    await call(finance.checkOff, FINANCE, params, { notes: " voided 9 ", shown });
    expect(await db.expenseFlag.findUniqueOrThrow({ where: { id: flag.id } })).toMatchObject({ checkedOffByUserId: 3, checkedOffAt: expect.any(Date), notes: "voided 9" });
  });

  it("an org with no settings row reads the defaults, and only the Board raises the daily posting limit", async () => {
    const before = (await call(finance.settings, FINANCE, {})).ExpenseOrgSettings as { qbMaxCreatesPerDay: number };
    expect(before).toMatchObject({ orgId: ORG, capitalReviewEnabled: true, capitalTotalThresholdCents: null, capitalLineItemThresholdCents: null });
    const raise = { qbMaxCreatesPerDay: before.qbMaxCreatesPerDay + 1 };

    await expect(call(finance.updateSettings, FINANCE, {}, raise)).rejects.toMatchObject(refused(403));
    await expect(call(finance.updateSettings, APPROVER, {}, raise)).rejects.toMatchObject(refused(403));
    expect(await db.expenseOrgSettings.count()).toBe(0);

    expect(await call(finance.updateSettings, BOARD, {}, raise)).toMatchObject({ ExpenseOrgSettings: raise });
    expect(await db.expenseOrgSettings.findUniqueOrThrow({ where: { orgId: ORG } })).toMatchObject(raise);
  });

  it("seeding the capital register stores each asset's cost, and seeds nothing for a bad cost or another caller", async () => {
    const row = { assetNumber: "ITFA7", description: "Lathe", costCents: 120_000 };
    await expect(call(finance.capitalSeed, FINANCE, {}, [row, { ...row, assetNumber: "ITFA8", costCents: 99.5 }])).rejects.toMatchObject(refused(400));
    await expect(call(finance.capitalSeed, BOARD, {}, [row])).rejects.toMatchObject(refused(403));
    expect(await db.capitalAsset.count()).toBe(0);

    expect(await call(finance.capitalSeed, FINANCE, {}, [row])).toMatchObject({ ExpenseCapitalSeedResult: { created: 1, errors: 0 } });
    expect(await db.capitalAsset.findMany()).toEqual([expect.objectContaining({ orgId: ORG, assetNumber: "ITFA007", costCents: 120_000, seeded: true })]);
  });

  it("the ledger of posted expenses lists this org's only", async () => {
    const mine = await seedExpense({ state: "qb_complete", receiptTotalCents: 4200 });
    const theirs = await seedExpense({ state: "qb_complete", orgId: "org-2" });
    await db.expenseEvent.createMany({ data: [{ orgId: ORG, expenseId: mine }, { orgId: "org-2", expenseId: theirs }] });

    expect(await call(finance.expenseEvents, FINANCE, {})).toMatchObject({
      ExpenseEvent: [{ expenseId: mine }],
      Expense: [{ id: mine, receiptTotalCents: 4200, state: "qb_complete" }],
    });
  });

  it("an unknown queue tab or view is refused, not read as everything", async () => {
    await expect(call(finance.financeQueue, FINANCE, {}, undefined, "?tab=nope")).rejects.toMatchObject(refused(400));
    await expect(call(expenses.queue, FINANCE, {}, undefined, "?view=nope")).rejects.toMatchObject(refused(400));
    await expect(call(expenses.queue, FINANCE, {})).rejects.toMatchObject(refused(400));
  });
});

describeDb("line decision routes", () => {
  /** One line in `bucket` waiting for its approval. */
  async function awaitingApproval(bucket: number | null = 100, state = "owner_approval", line: Parameters<typeof seedLineItem>[1] = {}) {
    const id = await seedExpense({ state });
    const lineItemId = await seedLineItem(id, line);
    const approvalId = await seedApproval(id, lineItemId, { budgetOwnerId: bucket });
    return { id, lineItemId, approvalId, params: { id, approvalId: String(approvalId) } };
  }

  it("an approver reads only their own bucket's approvals and seats, and never who signed", async () => {
    const SIGNER = 987_654_321;
    const { id, lineItemId, approvalId } = await awaitingApproval();
    const other = await seedLineItem(id);
    await seedApproval(id, other, { budgetOwnerId: 200 });
    for (const line of [lineItemId, other]) await db.expenseLineSignoff.create({ data: { expenseId: id, lineItemId: line, seat: "TREASURER", signerUserId: SIGNER } });

    const approvals = await call(expenses.lineItemApprovals, APPROVER, { id });
    expect((approvals.LineItemOwnerApproval as { id: number }[]).map((a) => a.id)).toEqual([approvalId]);
    expect((approvals.ExpenseBucketView as { id: number }[]).map((b) => b.id)).toEqual([100]);

    const { ExpenseLineSignoffStatus: seats } = await call(expenses.signoffs, APPROVER, { id });
    expect(seats).toEqual([expect.objectContaining({ lineItemId, filled: ["TREASURER"] })]);
    expect(JSON.stringify(seats)).not.toContain(String(SIGNER));
  });

  it("a Board member approves in place of a bucket's approver only with a reason, which is kept", async () => {
    const { approvalId, params } = await awaitingApproval();
    for (const body of [{}, { reason: "  " }]) await expect(call(expenses.approve, BOARD, params, body)).rejects.toMatchObject(refused(400));
    expect((await approvalRow(approvalId)).status).toBe("pending");

    await call(expenses.approve, BOARD, params, { reason: " approver away " });
    expect(await approvalRow(approvalId)).toMatchObject({ status: "approved", decidedByUserId: 5, notes: "approver away" });
  });

  it("an exception and its rejection each need a note, and the rejection ends the expense", async () => {
    const { id, approvalId, params } = await awaitingApproval();
    await expect(call(expenses.raise, APPROVER, params, { notes: " " })).rejects.toMatchObject(refused(400));
    expect((await approvalRow(approvalId)).status).toBe("pending");
    await call(expenses.raise, APPROVER, params, { notes: "not our purchase" });
    expect(await approvalRow(approvalId)).toMatchObject({ status: "exception_raised", notes: "not our purchase" });

    await expect(call(expenses.reject, FINANCE, params, { notes: "" })).rejects.toMatchObject(refused(400));
    await expect(call(expenses.reject, BOARD, params, { notes: "no" })).rejects.toMatchObject(refused(403));
    expect((await expenseRow(id)).stage).toBe("owner_approval");
    await call(expenses.reject, FINANCE, params, { notes: "personal purchase" });
    expect(await approvalRow(approvalId)).toMatchObject({ status: "rejected", notes: "personal purchase" });
    expect((await expenseRow(id)).stage).toBe("rejected");
    expect(await db.expenseEvent.count({ where: { expenseId: id } })).toBe(0);
  });

  it("finance makes a bucket final only with a note, and the line then waits for the new bucket's approver", async () => {
    const { approvalId, params } = await awaitingApproval();
    await call(expenses.raise, APPROVER, params, { notes: "not ours" });

    await expect(call(expenses.financeAssignOwner, FINANCE, params, { budgetOwnerId: 200, final: true })).rejects.toMatchObject(refused(400));
    expect(await approvalRow(approvalId)).toMatchObject({ budgetOwnerId: 100, bucketFinal: false });

    await call(expenses.financeAssignOwner, FINANCE, params, { budgetOwnerId: 200, final: true, note: "their event" });
    expect(await approvalRow(approvalId)).toMatchObject({ budgetOwnerId: 200, status: "finance_assigned", bucketFinal: true, notes: "their event" });
    await expect(call(expenses.raise, OTHER_APPROVER, params, { notes: "nor ours" })).rejects.toMatchObject(refused(409));
  });

  it("assigning a bucket maps the part for later expenses only when finance makes it permanent", async () => {
    const once = await awaitingApproval(null, "assign_ownership", { gtin13: GTIN });
    await call(expenses.assign, FINANCE, once.params, { budgetOwnerId: 100 });
    expect(await approvalRow(once.approvalId)).toMatchObject({ budgetOwnerId: 100, status: "pending" });
    expect(await db.partOwnerMap.count()).toBe(0);

    const always = await awaitingApproval(null, "assign_ownership", { gtin13: GTIN });
    await call(expenses.assign, FINANCE, always.params, { budgetOwnerId: 200, permanent: true });
    expect(await db.partOwnerMap.findMany()).toEqual([expect.objectContaining({ orgId: ORG, gtin13: GTIN, budgetOwnerId: 200 })]);
  });

  it("an approver of another bucket cannot raise an exception on a line they can see the expense of", async () => {
    const { id, approvalId, params } = await awaitingApproval();
    await seedApproval(id, await seedLineItem(id), { budgetOwnerId: 200 });
    await expect(call(expenses.raise, OTHER_APPROVER, params, { notes: "not theirs either" })).rejects.toMatchObject(refused(403));
    expect((await approvalRow(approvalId)).status).toBe("pending");
  });

  it("signing as Treasurer signs the listed lines and no others", async () => {
    const id = await seedExpense({ state: "qb_pending" });
    const [listed, unlisted] = [await seedLineItem(id), await seedLineItem(id)];
    for (const line of [listed, unlisted]) await seedApproval(id, line, { budgetOwnerId: 100, status: "approved", decidedByUserId: 2 });

    const { ExpenseLineSignoffStatus: status } = await call(expenses.signAll, FINANCE, { id }, { lineItemIds: [listed] });
    expect(status).toEqual([expect.objectContaining({ lineItemId: listed, filled: ["TREASURER"] })]);
    expect(await db.expenseLineSignoff.findMany({ select: { lineItemId: true, seat: true, signerUserId: true } })).toEqual([{ lineItemId: listed, seat: "TREASURER", signerUserId: 3 }]);
    expect(await db.expenseEvent.count({ where: { expenseId: id } })).toBe(0);
  });
});

describeDb("capital, tax and reimbursee Vendor routes", () => {
  it("a capital line is registered as one asset per unit, each at its share of the price and the tax", async () => {
    const id = await seedExpense({ state: "capital_review", taxCents: 1_000, receiptTotalCents: 11_000 });
    const lineItemId = await seedLineItem(id, { description: "Laser", quantity: 2, unitPriceCents: 5_000, totalPriceCents: 10_000 });
    await seedApproval(id, lineItemId, { budgetOwnerId: 100, status: "approved", decidedByUserId: 2 });
    const designation = { lineItems: [{ lineItemId, isCapital: true, capitalBudgetOwnerId: 100 }] };

    await expect(call(expenses.capitalReview, BOARD, { id }, designation)).rejects.toMatchObject(refused(403));
    expect((await expenseRow(id)).stage).toBe("capital_review");
    await call(expenses.capitalReview, FINANCE, { id }, designation);
    expect((await expenseRow(id)).stage).toBe("set_depreciation_cycle");

    const cycle = (depreciationYears: number) => ({ items: [{ lineItemId, depreciationYears, budgetOwnerId: 100 }] });
    await expect(call(expenses.depreciationCycle, FINANCE, { id }, cycle(0))).rejects.toMatchObject(refused(400));
    expect(await db.capitalAsset.count()).toBe(0);
    await call(expenses.depreciationCycle, FINANCE, { id }, cycle(5));

    const assets = await db.capitalAsset.findMany({ where: { sourceLineItemId: lineItemId }, orderBy: { unitIndex: "asc" }, select: { description: true, costCents: true, depreciationYears: true } });
    expect(assets).toEqual([5_500, 5_500].map((costCents) => ({ description: "Laser", costCents, depreciationYears: 5 })));
    expect((await expenseRow(id)).stage).toBe("qb_pending");
  });

  it("finance's tax approval covers the amount on the expense, and a blank note is stored as none", async () => {
    const id = await seedExpense({ state: "owner_approval", taxCents: 500, receiptTotalCents: 1_500 });
    await expect(call(expenses.taxApproval, BOARD, { id }, { note: null })).rejects.toMatchObject(refused(403));
    expect(await db.expenseTaxApproval.count({ where: { expenseId: id } })).toBe(0);

    await call(expenses.taxApproval, FINANCE, { id }, { note: "  " });
    expect(await db.expenseTaxApproval.findMany({ where: { expenseId: id } })).toEqual([expect.objectContaining({ taxCents: 500, approvedByUserId: 3, note: null })]);
  });

  it("the Vendor a reimbursee's Bills post to is linked by a QuickBooks id only", async () => {
    const vendor = { id: "55", displayName: "Pat Example" };
    const client: QbVendorClient = {
      search: async () => [vendor],
      byId: async (id) => (id === vendor.id ? vendor : null),
      findOrCreate: async () => ({ ...vendor, created: false }),
    };
    bindPorts({ signoff: people, people: { nameOf: async () => "Pat Example" }, quickbooks: { vendors: { open: async () => client } } });
    const id = await seedExpense({ state: "qb_pending", needsReimbursement: true, reimburseePersonId: 9 });

    await expect(call(expenses.reimburseeVendorOptions, FINANCE, { id }, undefined, "?q=P")).rejects.toMatchObject(refused(400));
    expect(await call(expenses.reimburseeVendorOptions, FINANCE, { id }, undefined, "?q=Pat")).toEqual({ ExpenseQbVendorOption: [vendor] });

    for (const body of [{ qbVendorId: "Pat Example" }, { qbVendorId: "55", createForReimbursee: true }]) {
      await expect(call(expenses.linkVendor, FINANCE, { id }, body)).rejects.toMatchObject(refused(400));
    }
    expect(await db.expenseReimburseeVendor.count()).toBe(0);
    await call(expenses.linkVendor, FINANCE, { id }, { qbVendorId: "55" });
    expect(await call(expenses.reimburseeVendor, FINANCE, { id })).toMatchObject({
      ExpenseReimburseeVendor: { reimburseePersonId: 9, qbVendorId: "55" },
      ExpenseReimburseeView: { personId: 9, name: "Pat Example" },
    });
  });
});
