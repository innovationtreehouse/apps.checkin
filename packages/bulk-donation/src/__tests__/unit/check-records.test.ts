/** Each outcome of checking a Benevity file's records, in the order the checks run. */
import { describe, expect, it } from "vitest";
import { checkRecords, type BenevityCsvResult, type BenevityRow, type Located } from "../../lib/csv-parser";

/** Records on consecutive lines, the first on line 1. */
const located = (...records: string[][]): Located[] => records.map((record, i) => ({ record, info: { lines: i + 1 } }));

const refused = (...issues: string[]): BenevityCsvResult => ({ ok: false, issues });
const accepted = (...rows: BenevityRow[]): BenevityCsvResult => ({ ok: true, rows });

/** The gift every row below is a variation of: $100.00 and a $50.00 match, less $2.50 and $1.00 in fees. */
const row = (over: Partial<BenevityRow> = {}): BenevityRow => ({
  nonprofitName: "",
  nonprofitId: "",
  disbursementId: "",
  disbursementDate: "2026-04-16",
  bankDate: "",
  bankReferenceId: "",
  paymentMethod: "",
  disbursementFrom: "",
  companyName: "",
  corporatePeerCampaign: "",
  projectName: "",
  projectId: "",
  transactionId: "T1",
  donationDate: "",
  donationAmountCents: 10000,
  matchAmountCents: 5000,
  currency: "USD",
  foreignExchangeRate: null,
  causeSupportFeeCents: 250,
  merchantFeeCents: 100,
  checkFeeCents: 0,
  donationFrequency: "",
  donationMethod: "",
  donationType: "",
  donorFirstName: "",
  donorLastName: "",
  donorComment: "",
  ...over,
});

const without = (cells: string[], ...dropped: string[]) => cells.filter((c) => !dropped.includes(c));

// The flat export: the header is on line 1 and the first gift on line 2.
const FLAT_HEADER = ["Transaction ID", "Disbursement Date", "Donation Amount", "Match Amount", "Cause Support Fee", "Merchant Fee", "Check Fee"];
const flatGift = (over: { id?: string; date?: string; amount?: string; match?: string; merchant?: string; check?: string } = {}) => [
  over.id ?? "T1", over.date ?? "2026-04-16", over.amount ?? "100.00", over.match ?? "50.00", "2.50", over.merchant ?? "1.00", over.check ?? "0.00",
];
const flat = (...rows: string[][]) => located(FLAT_HEADER, ...rows);

// The Donations Report: the header is on line 7 and the first gift on line 8.
const PREAMBLE = [
  ["Donations Report", ""],
  ["Charity Name", "Example Nonprofit"],
  ["Charity ID", "000-000000000"],
  ["Period Ending", "Thu 16 Apr 2026 0:00:00"],
  ["Payment Method", "EFT"],
  ["Disbursement ID", "DISB0000AA"],
];
const REPORT_HEADER = [
  "Company", "Donor First Name", "Transaction ID", "Currency",
  "Total Donation to be Acknowledged", "Match Amount", "Cause Support Fee", "Merchant Fee",
];
const reportGift = (over: { id?: string; currency?: string; match?: string; merchant?: string } = {}) => [
  "Example Co", "Pat", over.id ?? "T1", over.currency ?? "USD", "100.00", over.match ?? "50.00", "2.50", over.merchant ?? "1.00",
];
const reportRow = (over: Partial<BenevityRow> = {}) => row({
  nonprofitName: "Example Nonprofit",
  nonprofitId: "000-000000000",
  disbursementId: "DISB0000AA",
  paymentMethod: "EFT",
  companyName: "Example Co",
  donorFirstName: "Pat",
  ...over,
});
const report = (...rows: string[][]) => located(...PREAMBLE, REPORT_HEADER, ...rows);
const totals = (gross: string, match = "50.00", cause = "2.50", merchant = "1.00") => ["Totals", "", "", "", gross, match, cause, merchant];
const net = (amount: string) => ["Net Total Payment", amount];
const checkFee = (amount: string) => ["Check Fee", amount];

const SHORT_GIFT = reportGift().slice(0, -1);

describe("checkRecords", () => {
  it.each<[string, Located[], BenevityCsvResult]>([
    ["no header row", located(["Txn", "Donation Amount"], ["T1", "100.00"]),
      refused('no header row with a "Transaction ID" column; upload a Benevity donations export')],

    ["a flat export without its Check Fee column", located(without(FLAT_HEADER, "Check Fee"), flatGift().slice(0, -1)),
      refused('no "Check Fee" column; the header has: Transaction ID, Disbursement Date, Donation Amount, Match Amount, Cause Support Fee, Merchant Fee')],
    ["a report without two of its amount columns", located(...PREAMBLE, without(REPORT_HEADER, "Match Amount", "Merchant Fee")),
      refused('no "Match Amount" or "Merchant Fee" column; the header has: Company, Donor First Name, Transaction ID, Currency, Total Donation to be Acknowledged, Cause Support Fee')],

    ["a gift with too few cells", report(SHORT_GIFT), refused("line 8: 7 cells, but the header has 8")],
    ["a gift with too many cells", flat([...flatGift(), ""]), refused("line 2: 8 cells, but the header has 7")],

    ["an amount that isn't a number", flat(flatGift({ amount: "x" })), refused('line 2 (T1), "Donation Amount": not a number: "x"')],
    ["a gift with no disbursement date", flat(flatGift({ date: "" })), refused('line 2 (T1), "Disbursement Date": no disbursement date')],

    ["several problems in file order, with the negative fee last",
      report(reportGift({ merchant: "-1.00" }), reportGift({ id: "T2", match: "y", currency: "CAD" }), SHORT_GIFT, checkFee("5.00")),
      refused(
        'line 9 (T2), "Match Amount": not a number: "y"',
        'line 9 (T2), "Currency": "CAD" is not USD; only USD gifts can be imported',
        "line 10: 7 cells, but the header has 8",
        'line 11, "Check Fee": "5.00" is a disbursement-level fee this import cannot assign to a gift',
        'line 8 (T1), "Merchant Fee": the fee is negative ("-1.00") and the file has no "Net Total Payment" line to check it against',
      )],

    ["a check fee footer that isn't zero", report(reportGift(), checkFee("5.00")),
      refused('line 9, "Check Fee": "5.00" is a disbursement-level fee this import cannot assign to a gift')],
    ["a check fee footer of zero", report(reportGift(), checkFee("0.00")), accepted(reportRow())],

    ["a negative fee and no Net Total Payment line", flat(flatGift({ check: "-1.00" })),
      refused('line 2 (T1), "Check Fee": the fee is negative ("-1.00") and the file has no "Net Total Payment" line to check it against')],
    ["a negative fee the Net Total Payment agrees with", report(reportGift({ merchant: "-1.00" }), net("148.50")),
      accepted(reportRow({ merchantFeeCents: -100 }))],
    ["a negative fee the Net Total Payment disagrees with", report(reportGift({ merchant: "-1.00" }), net("146.50")),
      refused('line 9: "Net Total Payment" is $146.50 but the gifts net to $148.50')],

    ["Totals off by a cent", report(reportGift(), totals("100.01")),
      refused('line 9, Totals, "Total Donation to be Acknowledged": report says $100.01, gifts add up to $100.00')],
    ["Totals and Net Total Payment both wrong, the Totals first", report(reportGift(), net("146.51"), totals("100.01")),
      refused(
        'line 10, Totals, "Total Donation to be Acknowledged": report says $100.01, gifts add up to $100.00',
        'line 9: "Net Total Payment" is $146.51 but the gifts net to $146.50',
      )],
    ["a bad gift, which leaves wrong Totals and Net Total Payment lines uncompared",
      report(reportGift(), reportGift({ id: "T2", match: "y" }), totals("999.00"), net("999.00")),
      refused('line 9 (T2), "Match Amount": not a number: "y"')],

    ["a flat header with no gifts", flat(), accepted()],
    ["a report header with no gifts", report(), accepted()],
    ["a row with no Transaction ID, which is skipped", flat(flatGift({ id: "", amount: "x" }), flatGift()), accepted(row())],

    ["a good flat export", flat(flatGift(), flatGift({ id: "T2", amount: "1,500.00", merchant: "0.00", check: "0.25" })),
      accepted(row(), row({ transactionId: "T2", donationAmountCents: 150000, merchantFeeCents: 0, checkFeeCents: 25 }))],
    ["a good report", report(reportGift(), reportGift({ id: "T2" }), totals("200.00", "100.00", "5.00", "2.00"), checkFee("0.00"), net("293.00")),
      accepted(reportRow(), reportRow({ transactionId: "T2" }))],
  ])("%s", (_name, records, expected) => {
    expect(checkRecords(records)).toEqual(expected);
  });
});
