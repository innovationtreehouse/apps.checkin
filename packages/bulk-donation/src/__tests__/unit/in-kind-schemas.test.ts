import { describe, expect, it } from "vitest";
import type { ZodType } from "zod";
import { bodyErrors } from "../../components/bodyErrors";
import {
  InKindDecisionInputSchema, InKindQbResolveInputSchema, ManualInKindInputSchema,
  MAX_IN_KIND_DESCRIPTION, MAX_IN_KIND_LINE_QUANTITY, MAX_IN_KIND_LINE_VALUE_CENTS, MAX_IN_KIND_LINES, MAX_IN_KIND_QB_REASON, MAX_IN_KIND_TOTAL_CENTS, MAX_QB_ID,
} from "../../lib/in-kind-schemas";

const chars = (n: number) => "x".repeat(n);

const LINE = { gtin13: "0011111111116", quantity: 2, description: "Drill", suggestedValueCents: 4000 };
const GIFT = {
  donor: { firstName: "Jane", lastName: "Doe", companyName: null, email: "donor@example.org", noEmail: false },
  donationDate: "2026-10-01",
  lines: [LINE],
};
const gift = (line: Record<string, unknown>) => ({ ...GIFT, lines: [LINE, { ...LINE, ...line }] });
const giftLines = (count: number) => ({ ...GIFT, lines: Array.from({ length: count }, () => ({ ...LINE, suggestedValueCents: null })) });

const ACCEPT = { outcome: "accept", bucketId: 1, confirmOutsideDonorHousehold: true, confirmGoodsReceived: true };
const accept = (...cents: number[]) => ({ ...ACCEPT, lineValues: cents.map((valueCents, i) => ({ lineId: i + 1, valueCents })) });

/** The paths a schema refuses, as "lines.1.quantity"; empty when it accepts the body. */
const refused = (schema: ZodType, body: unknown) =>
  schema.safeParse(body).error?.issues.map((issue) => issue.path.join(".")) ?? [];

describe("a gift recorded without a receipt", () => {
  it.each([
    ["a full gift", GIFT],
    ["a donor with no email", { ...GIFT, donor: { ...GIFT.donor, email: null, noEmail: true } }],
    ["a line with no description or value", gift({ description: null, suggestedValueCents: null })],
    ["the smallest quantity and value", gift({ quantity: 1, suggestedValueCents: 0 })],
    ["the largest quantity", gift({ quantity: MAX_IN_KIND_LINE_QUANTITY })],
    ["the longest description", gift({ description: chars(MAX_IN_KIND_DESCRIPTION) })],
    ["the largest value and total", { ...GIFT, lines: [{ ...LINE, suggestedValueCents: MAX_IN_KIND_LINE_VALUE_CENTS }] }],
    ["the most lines", giftLines(MAX_IN_KIND_LINES)],
  ])("accepts %s", (_name, body) => {
    expect(refused(ManualInKindInputSchema, body)).toEqual([]);
  });

  it.each([
    ["a date that isn't real", { ...GIFT, donationDate: "2026-02-30" }, "donationDate"],
    ["a blank donor name", { ...GIFT, donor: { ...GIFT.donor, firstName: " " } }, "donor.firstName"],
    ["a quantity of 0", gift({ quantity: 0 }), "lines.1.quantity"],
    ["part of a unit", gift({ quantity: 1.5 }), "lines.1.quantity"],
    ["a quantity over the limit", gift({ quantity: MAX_IN_KIND_LINE_QUANTITY + 1 }), "lines.1.quantity"],
    ["a description over the limit", gift({ description: chars(MAX_IN_KIND_DESCRIPTION + 1) }), "lines.1.description"],
    ["a value below 0", gift({ suggestedValueCents: -1 }), "lines.1.suggestedValueCents"],
    ["a value over the limit", gift({ suggestedValueCents: MAX_IN_KIND_LINE_VALUE_CENTS + 1 }), "lines.1.suggestedValueCents"],
    ["a total one cent over the limit", { ...GIFT, lines: [{ ...LINE, suggestedValueCents: MAX_IN_KIND_TOTAL_CENTS }, { ...LINE, suggestedValueCents: 1 }] }, "lines"],
    ["no lines", giftLines(0), "lines"],
    ["one line too many", giftLines(MAX_IN_KIND_LINES + 1), "lines"],
  ])("refuses %s", (_name, body, path) => {
    expect(refused(ManualInKindInputSchema, body)).toContain(path);
  });
});

describe("a decision on a gift", () => {
  it.each([
    ["an accept", ACCEPT],
    ["a refusal", { outcome: "refuse", confirmOutsideDonorHousehold: true }],
    ["a return", { outcome: "return", confirmOutsideDonorHousehold: true }],
    ["the smallest value", accept(1)],
    ["the largest value and total", accept(MAX_IN_KIND_LINE_VALUE_CENTS)],
    ["a value on the most lines", accept(...Array.from({ length: MAX_IN_KIND_LINES }, () => 1))],
  ])("accepts %s", (_name, body) => {
    expect(refused(InKindDecisionInputSchema, body)).toEqual([]);
  });

  it.each([
    ["a bucket id of 0", { ...ACCEPT, bucketId: 0 }, "bucketId"],
    ["an unticked household box", { ...ACCEPT, confirmOutsideDonorHousehold: false }, "confirmOutsideDonorHousehold"],
    ["a value of 0", accept(1, 0), "lineValues.1.valueCents"],
    ["a value over the limit", accept(1, MAX_IN_KIND_LINE_VALUE_CENTS + 1), "lineValues.1.valueCents"],
    ["a total one cent over the limit", accept(MAX_IN_KIND_TOTAL_CENTS, 1), "lineValues"],
    ["a value on one line too many", accept(...Array.from({ length: MAX_IN_KIND_LINES + 1 }, () => 1)), "lineValues"],
  ])("refuses %s", (_name, body, path) => {
    expect(refused(InKindDecisionInputSchema, body)).toContain(path);
  });
});

describe("a QuickBooks action on a gift", () => {
  const skip = { action: "skip", basis: "not_to_book", reason: "Given back" };
  it.each([
    ["book", { action: "book" }],
    ["skip", { ...skip, checkedQuickBooks: true }],
    ["skip with the longest reason", { ...skip, reason: chars(MAX_IN_KIND_QB_REASON) }],
    ["match with the longest id", { action: "match", journalEntryId: chars(MAX_QB_ID) }],
    ["match pair with the longest ids", { action: "match", depositId: chars(MAX_QB_ID), purchaseId: chars(MAX_QB_ID) }],
    ["clear with the longest reason", { action: "clear", reason: chars(MAX_IN_KIND_QB_REASON) }],
    ["set-account with the longest id", { action: "set-account", lineId: 9, quickBooksAccountId: "6".repeat(64) }],
  ])("accepts %s", (_name, body) => {
    expect(refused(InKindQbResolveInputSchema, body)).toEqual([]);
  });

  it.each([
    ["a blank skip reason", { ...skip, reason: " " }, "reason"],
    ["a skip reason over the limit", { ...skip, reason: chars(MAX_IN_KIND_QB_REASON + 1) }, "reason"],
    ["a journal entry id over the limit", { action: "match", journalEntryId: chars(MAX_QB_ID + 1) }, "journalEntryId"],
    ["a purchase id over the limit", { action: "match", depositId: "51", purchaseId: chars(MAX_QB_ID + 1) }, "purchaseId"],
    ["a clear reason over the limit", { action: "clear", reason: chars(MAX_IN_KIND_QB_REASON + 1) }, "reason"],
    ["an account id that isn't digits", { action: "set-account", lineId: 9, quickBooksAccountId: "Supplies" }, "quickBooksAccountId"],
    ["an account id over the limit", { action: "set-account", lineId: 9, quickBooksAccountId: "6".repeat(65) }, "quickBooksAccountId"],
  ])("refuses %s and names only its field", (_name, body, path) => {
    expect(refused(InKindQbResolveInputSchema, body)).toEqual([path]);
  });
});

describe("bodyErrors", () => {
  const words = { "lines.quantity": "Fix the quantity", lines: "Too many lines", "lines:custom": "Total too high" };

  it("answers null for a body the schema accepts", () => {
    expect(bodyErrors(ManualInKindInputSchema, GIFT, words)).toBeNull();
  });

  it("words a line's refusal on that line only", () => {
    expect(bodyErrors(ManualInKindInputSchema, gift({ quantity: 0 }), words)).toEqual({ "lines.1.quantity": "Fix the quantity" });
  });

  it("tells a gift with too many lines from one whose total is too high", () => {
    expect(bodyErrors(ManualInKindInputSchema, giftLines(MAX_IN_KIND_LINES + 1), words)).toEqual({ lines: "Too many lines" });
    const over = { ...GIFT, lines: [{ ...LINE, suggestedValueCents: MAX_IN_KIND_TOTAL_CENTS }, LINE] };
    expect(bodyErrors(ManualInKindInputSchema, over, words)).toEqual({ lines: "Total too high" });
  });

  it("keeps the schema's message for a refusal it has no words for", () => {
    const over = { ...GIFT, lines: [{ ...LINE, suggestedValueCents: MAX_IN_KIND_TOTAL_CENTS }, LINE] };
    expect(bodyErrors(ManualInKindInputSchema, over, {})).toEqual({ form: "The suggested total is over the limit" });
  });
});
