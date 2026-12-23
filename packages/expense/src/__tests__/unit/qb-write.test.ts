/** The QuickBooks entry composed from gateway-stripped rows — no database. */
import { describe, it, expect } from "vitest";
import { composeWrite, paymentTypeOf } from "../../qb-write";

const POSTING = { paymentType: "CreditCard" as const, paymentAccountId: "41", tipAccountId: null, feeAccountId: null };

/** A two-line card charge as the gateway passes it. */
function bag(expense: Record<string, unknown> = {}) {
  return {
    Expense: { id: "e1", receiptDate: "2026-09-10", needsReimbursement: false, vendorName: "Acme", noteInLieuOfReceipt: false, tipCents: 0, feeCents: 0, ...expense },
    ExpenseLineItem: [
      { id: 1, description: "Plywood", resolvedQbAccount: "60", totalPriceCents: 700, allocatedTaxCents: 50, allocatedShippingCents: 20, allocatedDiscountCents: 10 },
      { id: 2, description: "Screws", resolvedQbAccount: "61", totalPriceCents: 300, allocatedTaxCents: null, allocatedShippingCents: null, allocatedDiscountCents: null },
    ],
    LineItemOwnerApproval: [{ lineItemId: 1, budgetOwnerId: 7 }, { lineItemId: 2, budgetOwnerId: 100 }],
    BudgetOwner: [{ id: 7, name: "bucket-7", quickBooksClassId: "97" }, { id: 100, name: "bucket-100", quickBooksClassId: "9100" }],
    ExpenseReimburseeVendor: [{ qbVendorId: "77" }],
  };
}

describe("composeWrite", () => {
  it("a card charge is a Purchase from the payment account, a line per item with its account and Class", () => {
    expect(composeWrite(bag(), POSTING)).toEqual({
      write: {
        entity: "Purchase",
        fields: {
          txnDate: "2026-09-10",
          paymentType: "CreditCard",
          accountId: "41",
          lines: [
            { amountCents: 760, accountId: "60", classId: "97", description: "Plywood" },
            { amountCents: 300, accountId: "61", classId: "9100", description: "Screws" },
          ],
          memo: "Acme",
        },
      },
      lineAccounts: new Map([[1, "60"], [2, "61"]]),
      tipAccountId: null, feeAccountId: null,
    });
  });

  it.each([
    ["a card charge", { needsReimbursement: false }],
    ["a reimbursement", { needsReimbursement: true }],
  ])("marks a note's memo and leaves a receipt's as the store's name: %s", (_label, kind) => {
    expect(composeWrite(bag({ ...kind, noteInLieuOfReceipt: true }), POSTING)).toMatchObject({ write: { fields: { memo: "Acme (note in lieu of receipt)" } } });
    expect(composeWrite(bag(kind), POSTING)).toMatchObject({ write: { fields: { memo: "Acme" } } });
  });

  it("with no store, a note's memo is the mark alone and a receipt has no memo", () => {
    expect(composeWrite(bag({ vendorName: null, noteInLieuOfReceipt: true }), POSTING)).toMatchObject({ write: { fields: { memo: "(note in lieu of receipt)" } } });
    expect(composeWrite(bag({ vendorName: null }), POSTING)).toHaveProperty("write.fields.memo", undefined);
  });

  it("a note mark the gateway stripped fails the post", () => {
    const { noteInLieuOfReceipt: _stripped, ...expense } = bag().Expense;
    expect(composeWrite({ ...bag(), Expense: expense }, POSTING)).toEqual({ error: "the expense's note mark did not pass the outbound gateway" });
  });

  it("posts a tip as its own line on the books map's tip account, in the Class of the line that books the most", () => {
    const built = composeWrite(bag({ tipCents: 250 }), { ...POSTING, tipAccountId: "88" });
    expect(built).toMatchObject({ write: { fields: { lines: [
      { amountCents: 760, accountId: "60" },
      { amountCents: 300, accountId: "61" },
      { amountCents: 250, accountId: "88", classId: "97", description: "Tip" },
    ] } } });
    expect(built).toMatchObject({ lineAccounts: new Map([[1, "60"], [2, "61"]]), tipAccountId: "88" });
  });

  it("a tip with no tips account on the books map waits on finance", () => {
    expect(composeWrite(bag({ tipCents: 250 }), POSTING)).toEqual({ unpostable: "the expense has a tip and the books map has no tips account" });
  });

  it("a tip the gateway stripped fails the post", () => {
    const { tipCents: _stripped, ...expense } = bag().Expense;
    expect(composeWrite({ ...bag(), Expense: expense }, POSTING)).toEqual({ error: "the expense's tip did not pass the outbound gateway" });
  });

  it("posts a fee as its own line on the books map's fees account, after the tip, in the Class of the line that books the most", () => {
    const built = composeWrite(bag({ tipCents: 250, feeCents: 125 }), { ...POSTING, tipAccountId: "88", feeAccountId: "89" });
    expect(built).toMatchObject({ write: { fields: { lines: [
      { amountCents: 760, accountId: "60" },
      { amountCents: 300, accountId: "61" },
      { amountCents: 250, accountId: "88", classId: "97", description: "Tip" },
      { amountCents: 125, accountId: "89", classId: "97", description: "Fee" },
    ] } } });
    expect(built).toMatchObject({ tipAccountId: "88", feeAccountId: "89" });
  });

  it("a fee with no fees account on the books map waits on finance", () => {
    expect(composeWrite(bag({ feeCents: 125 }), POSTING)).toEqual({ unpostable: "the expense has a fee and the books map has no fees account" });
  });

  it("a fee the gateway stripped fails the post", () => {
    const { feeCents: _stripped, ...expense } = bag().Expense;
    expect(composeWrite({ ...bag(), Expense: expense }, POSTING)).toEqual({ error: "the expense's fee did not pass the outbound gateway" });
  });

  it("a reimbursement is a Bill to the reimbursee's Vendor", () => {
    expect(composeWrite(bag({ needsReimbursement: true }), POSTING)).toMatchObject({
      write: { entity: "Bill", fields: { txnDate: "2026-09-10", vendorId: "77", memo: "Acme" } },
    });
  });

  it("a reimbursement whose flag did not pass is not posted as a card charge", () => {
    const { needsReimbursement: _flag, ...expense } = bag().Expense;
    expect(composeWrite({ ...bag(), Expense: expense }, POSTING)).toEqual({ error: expect.stringMatching(/reimbursement flag/) });
  });

  it("a line whose price did not pass fails the post", () => {
    const [first, second] = bag().ExpenseLineItem;
    const { totalPriceCents: _price, ...stripped } = first;
    expect(composeWrite({ ...bag(), ExpenseLineItem: [stripped, second] }, POSTING)).toEqual({ error: expect.stringMatching(/did not pass/) });
  });

  it.each([
    ["no receipt date", { ...bag(), Expense: { ...bag().Expense, receiptDate: null } }, /no receipt date/],
    ["no lines", { ...bag(), ExpenseLineItem: [] }, /no lines/],
    ["a line with no resolved account", { ...bag(), ExpenseLineItem: [{ ...bag().ExpenseLineItem[0], resolvedQbAccount: null }, bag().ExpenseLineItem[1]] }, /"Plywood" has no resolved QuickBooks account/],
    ["a line whose account is not a QuickBooks id", { ...bag(), ExpenseLineItem: [{ ...bag().ExpenseLineItem[0], resolvedQbAccount: "6010 Supplies" }, bag().ExpenseLineItem[1]] }, /"Plywood" has account "6010 Supplies", not a QuickBooks id/],
  ])("an expense with %s waits for finance, not a retry", (_case, rows, reason) => {
    expect(composeWrite(rows, POSTING)).toEqual({ unpostable: expect.stringMatching(reason) });
  });

  it("a receipt date the gateway stripped fails the post", () => {
    const { receiptDate: _date, ...expense } = bag().Expense;
    expect(composeWrite({ ...bag(), Expense: expense }, POSTING)).toEqual({ error: expect.stringMatching(/receipt date did not pass/) });
  });

  it("a line account the gateway stripped fails the post", () => {
    const [first, second] = bag().ExpenseLineItem;
    const { resolvedQbAccount: _account, ...stripped } = first;
    expect(composeWrite({ ...bag(), ExpenseLineItem: [stripped, second] }, POSTING)).toEqual({ error: expect.stringMatching(/account did not pass/) });
  });

  it("a field the write does not read never reaches it", () => {
    const built = composeWrite(bag({ reimbursementFor: "Pat Example" }), POSTING);
    expect(JSON.stringify("write" in built ? built.write : built)).not.toContain("Pat Example");
  });
});

describe("how the payment account pays", () => {
  it.each([["Credit Card", "CreditCard"], ["Bank", "Cash"], ["Accounts Payable", null], [undefined, null]])("an account of type %s pays by %s", (accountType, paymentType) => {
    expect(paymentTypeOf(accountType)).toBe(paymentType);
  });
});
