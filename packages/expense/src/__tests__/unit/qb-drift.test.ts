/** QuickBooks drift: which fields of a created QuickBooks entry differ from what was posted. */
import { describe, it, expect } from "vitest";
import { qbKey, type QboBill } from "@checkin/quickbooks";
import { todaysSlice } from "@checkin/quickbooks";
import { baselineOf, driftOf, expectedEntryOf, observedOf, type PostedEntry } from "../../lib/expense-qb-drift";
import { postedValues } from "../../lib/flags";

const key = qbKey("expense", "e1");
const posted: PostedEntry = { key, amountCents: 1000, accounts: ["60", "61"], vendorId: "77" };
const line = (amount: number, account: string) => ({ Amount: amount, AccountBasedExpenseLineDetail: { AccountRef: { value: account } } });
const entry = (over: Partial<QboBill> = {}): QboBill => ({
  Id: "5000",
  TxnDate: "2026-09-10",
  TotalAmt: 10,
  VendorRef: { value: "77" },
  PrivateNote: `Acme\n[checkin:${key}]`,
  Line: [line(3, "61"), line(7, "60")],
  ...over,
});

describe("driftOf", () => {
  it("finds nothing when the entry is as posted, in any line order", () => {
    expect(driftOf(posted, entry())).toEqual([]);
  });

  it("names a missing entry", () => {
    expect(driftOf(posted, undefined)).toEqual(["missing"]);
  });

  it("names each edited field", () => {
    expect(driftOf(posted, entry({ TotalAmt: 10.01 }))).toEqual(["amount"]);
    expect(driftOf(posted, entry({ PrivateNote: "Acme" }))).toEqual(["key"]);
    expect(driftOf(posted, entry({ PrivateNote: `[checkin:${key}] [checkin:${qbKey("expense", "e2")}]` }))).toEqual(["key"]);
    expect(driftOf(posted, entry({ Line: [line(3, "61"), line(7, "62")] }))).toEqual(["accounts"]);
    expect(driftOf(posted, entry({ Line: [line(10, "60")] }))).toEqual(["accounts"]);
    expect(driftOf(posted, entry({ VendorRef: { value: "78" } }))).toEqual(["vendor"]);
    expect(driftOf(posted, entry({ TotalAmt: 12, VendorRef: undefined }))).toEqual(["amount", "vendor"]);
  });

  it("ignores a line's Class, which finance may re-class in QuickBooks", () => {
    const classed = (amount: number, account: string, classId: string) => ({
      Amount: amount,
      AccountBasedExpenseLineDetail: { AccountRef: { value: account }, ClassRef: { value: classId } },
    });
    expect(driftOf(posted, entry({ Line: [classed(3, "61", "8"), classed(7, "60", "9")] }))).toEqual([]);
    expect(driftOf(posted, entry({ TotalAmt: 11, Line: [classed(3, "61", "8"), classed(7, "60", "9")] }))).toEqual(["amount"]);
  });

  it("checks no vendor on a Purchase", () => {
    expect(driftOf({ ...posted, vendorId: null }, entry({ VendorRef: undefined }))).toEqual([]);
  });
});

describe("baselineOf", () => {
  const hand = entry({ PrivateNote: "hand-booked" });

  it("holds a hand-booked entry as it is, so the same entry shows no drift", () => {
    expect(baselineOf(hand)).toEqual({ key: undefined, amountCents: 1000, accounts: ["60", "61"], vendorId: "77", txnDate: hand.TxnDate });
    expect(driftOf(baselineOf(hand), hand)).toEqual([]);
  });

  it("survives a JSON round trip with no key", () => {
    const stored = JSON.parse(JSON.stringify(baselineOf(hand))) as PostedEntry;
    expect(driftOf(stored, hand)).toEqual([]);
    expect(driftOf(stored, { ...hand, TotalAmt: 11 })).toEqual(["amount"]);
  });
});

describe("observedOf", () => {
  it("holds what QuickBooks shows for each drifted field only", () => {
    const edited = entry({ TotalAmt: 2010.01, VendorRef: { value: "78" } });
    expect(JSON.parse(observedOf(edited, ["amount", "vendor"]))).toEqual({ amount: 201001, vendor: "78" });
    expect(JSON.parse(observedOf(entry({ PrivateNote: "Acme" }), ["key"]))).toEqual({ key: null });
    expect(JSON.parse(observedOf(entry({ Line: [line(10, "62"), line(0, "60")] }), ["accounts"]))).toEqual({ accounts: ["60", "62"] });
    expect(JSON.parse(observedOf(undefined, ["missing"]))).toEqual({ missing: true });
  });

  it("differs when a drifted field moves again", () => {
    expect(observedOf(entry({ TotalAmt: 10.01 }), ["amount"])).not.toBe(observedOf(entry({ TotalAmt: 2010.01 }), ["amount"]));
  });

  it("ignores a line's Class", () => {
    const classedLine = { Amount: 10, AccountBasedExpenseLineDetail: { AccountRef: { value: "62" }, ClassRef: { value: "8" } } };
    const classed = entry({ Line: [classedLine] });
    const plain = entry({ Line: [line(10, "62")] });
    expect(observedOf(classed, ["accounts"])).toBe(observedOf(plain, ["accounts"]));
  });
});

describe("expectedEntryOf", () => {
  const expense: Parameters<typeof expectedEntryOf>[0] = { id: "e1", qbMatchState: "CREATED", qbTxnEntity: "Bill", qbVendorId: "77", receiptDate: "2026-09-10", qbMatchBaseline: null, tipCents: 0, feeCents: 0, qbTipAccountId: null, qbFeeAccountId: null };
  const lineOf = (totalPriceCents: number, qbAccountId: string | null) =>
    ({ totalPriceCents, allocatedTaxCents: null, allocatedShippingCents: null, allocatedDiscountCents: null, qbAccountId });

  it("a created expense expects what the drain posted, its date included", () => {
    expect(expectedEntryOf(expense, [lineOf(300, "61"), lineOf(700, "60")])).toEqual({ ...posted, accounts: ["61", "60"], txnDate: "2026-09-10" });
  });

  it("expects a tip in the amount and its posted account among the accounts", () => {
    const withTip = { ...expense, tipCents: 250, qbTipAccountId: "88" };
    expect(expectedEntryOf(withTip, [lineOf(300, "61"), lineOf(700, "60")])).toMatchObject({ amountCents: 1250, accounts: ["61", "60", "88"] });
    expect(expectedEntryOf({ ...withTip, qbTipAccountId: null }, [lineOf(1000, "60")])?.accounts).toBeUndefined();
  });

  it("expects a fee in the amount and its posted account among the accounts", () => {
    const withFee = { ...expense, feeCents: 125, qbFeeAccountId: "89" };
    expect(expectedEntryOf(withFee, [lineOf(300, "61"), lineOf(700, "60")])).toMatchObject({ amountCents: 1125, accounts: ["61", "60", "89"] });
    expect(expectedEntryOf({ ...withFee, qbFeeAccountId: null }, [lineOf(1000, "60")])?.accounts).toBeUndefined();
  });

  it("skips the accounts when a line has none, and expects nothing of an expense not in QuickBooks", () => {
    expect(expectedEntryOf(expense, [lineOf(1000, null)])?.accounts).toBeUndefined();
    expect(expectedEntryOf({ ...expense, qbMatchState: "UNMATCHED" }, [])).toBeNull();
  });

  it("a re-dated entry drifts on its date alone, and the Posted column shows the posted date", () => {
    const expected = expectedEntryOf(expense, [lineOf(300, "61"), lineOf(700, "60")]);
    expect(expected && driftOf(expected, entry({ TxnDate: "2026-09-11" }))).toEqual(["date"]);
    expect(postedValues(expected).date).toBe("2026-09-10");
  });
});

describe("todaysSlice", () => {
  const day = (n: number) => new Date(n * 86_400_000 + 3_600_000);

  it("checks everything when under the cap", () => {
    expect(todaysSlice([1, 2, 3], 5, day(9))).toEqual([1, 2, 3]);
  });

  it("covers every id within ceil(n / cap) days, cap per day", () => {
    const ids = Array.from({ length: 7 }, (_, i) => i);
    const seen = new Set<number>();
    for (let d = 100; d < 103; d++) {
      const slice = todaysSlice(ids, 3, day(d));
      expect(slice).toHaveLength(3);
      slice.forEach((id) => seen.add(id));
    }
    expect(seen.size).toBe(7);
  });
});
