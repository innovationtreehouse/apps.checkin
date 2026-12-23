import { describe, expect, it } from "vitest";
import { noteText } from "../../lib/note";
import { EditReceiptSchema, UploadInputSchema } from "../../lib/schemas";
import { NEUTRAL_CONTEXT, receiptGuards } from "../../workflows/receipt.guards";

const note = {
  needsReimbursement: true, retailer: "Acme", receiptDate: "2026-12-01", currency: "USD",
  shippingCents: 0, taxCents: 150, tipCents: 0, feeCents: 0, discountCents: 0, receiptTotalCents: 2150,
  noteReason: "Lost", notePaymentType: "own_card",
};
const lines = [{ description: "Bolt", quantity: 2, unitPriceCents: 1000, totalPriceCents: 2000 }];

describe("the text a purchaser signs", () => {
  it("states every detail the policy asks a note for, then the statement", () => {
    expect(noteText(note, lines, "Pat Doe").split("\n")).toEqual([
      "Purchaser: Pat Doe",
      "Store: Acme",
      "Date: 2026-12-01",
      "Item: Bolt, 2 × $10.00 = $20.00",
      "Tax: $1.50",
      "Total: $21.50 USD",
      "Paid with: The purchaser's own card",
      "Why there is no receipt: Lost",
      "",
      "I paid for these items for the organization. The details above are true to the best of my knowledge. I don't have a receipt, for the reason given. I haven't been repaid for this purchase, and I haven't submitted it another way.",
    ]);
  });

  it("on a card charge says the organization's card paid, and claims no repayment", () => {
    expect(noteText({ ...note, needsReimbursement: false, notePaymentType: "org_card" }, lines, "Pat Doe")).toContain(
      "I made this purchase for the organization with its card. The details above are true to the best of my knowledge. I don't have a receipt, for the reason given. I haven't submitted it another way.",
    );
  });

  it("leaves out the purchaser for a reader not told who it is", () => {
    expect(noteText(note, lines, null)).toBe(noteText(note, lines, "Pat Doe").replace("Purchaser: Pat Doe\n", ""));
  });
});

describe("a note's input", () => {
  const details = { retailer: "Acme", receiptDate: "2026-12-01", receiptTotal: "20", lineItems: [{ description: "Bolt", quantity: 2, unitPrice: 10 }] };

  it("takes a reason with typed details", () => {
    expect(UploadInputSchema.parse({ details, noteReason: " Lost " }).noteReason).toBe("Lost");
  });

  it.each<[string, Record<string, unknown>]>([
    ["a blank reason", { details, noteReason: "  " }],
    ["no details", { noteReason: "Lost" }],
    ["a payment type with no reason", { details, notePaymentType: "cash" }],
    ["an unknown payment type", { details, noteReason: "Lost", notePaymentType: "barter" }],
    ["a gift of goods", { details, noteReason: "Lost", isInKind: true, donor: { self: true } }],
  ])("refuses %s", (_label, input) => {
    expect(UploadInputSchema.safeParse(input).success).toBe(false);
  });

  it("an edit can't blank the reason", () => {
    expect(EditReceiptSchema.safeParse({ noteReason: " " }).success).toBe(false);
  });
});

it("an unsigned note waits for its signature even when nothing is owed", () => {
  expect(receiptGuards.needsSubmitterReview({ ...NEUTRAL_CONTEXT, isNote: true })).toBe(true);
  expect(receiptGuards.needsSubmitterReview({ ...NEUTRAL_CONTEXT, isNote: true, submitterReviewed: true })).toBe(false);
});
