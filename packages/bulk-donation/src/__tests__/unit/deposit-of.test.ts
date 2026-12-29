/** Each outcome of building a disbursement's deposit, in the order the checks run. */
import { describe, expect, it } from "vitest";
import { depositOf } from "../../lib/deposit-handover";
import type { DisbursementPayloadV1 } from "../../lib/disbursement-payload";

type Item = DisbursementPayloadV1["items"][number];

const item = (over: Partial<Item> = {}): Item => ({ type: "donation", account: "", accountId: "60", amountCents: 1000, transactionId: "OWNED", ...over });
const fees = (over: Partial<Item> = {}) => item({ type: "fees", accountId: undefined, amountCents: 40, ...over });

const gifts = [
  { transactionId: "OWNED", budgetOwnerId: 1, isOrganizationalLevel: false },
  { transactionId: "OTHER", budgetOwnerId: 2, isOrganizationalLevel: false },
  { transactionId: "ORG", budgetOwnerId: 1, isOrganizationalLevel: true },
  { transactionId: "UNOWNED", budgetOwnerId: null, isOrganizationalLevel: false },
];

const build = (items: Item[], disbursementDate: string | null = "2026-09-10") =>
  depositOf({ version: 1, orgId: "org", disbursementId: "IN-PAYLOAD", disbursementDate, disbursementFrom: "Benevity", items }, gifts, "D1");

const NO_DATE = "it has no disbursement date";
const NOT_IN = "gift GONE is not in the disbursement";
const NO_OWNER = "gift UNOWNED has no owner";
const OLD_FEES = "it was finished before fees came out of income, so its fees have no account to book to";
const NO_ACCOUNT = "it was finished before its account rules named QuickBooks accounts, so the app can't tell which accounts it books to";
const NO_NET = "it nets to zero or less, so no deposit is due";

describe("depositOf", () => {
  it.each<[string, Item[], string | null, string]>([
    ["no date", [item()], null, NO_DATE],
    ["a blank date", [item()], "", NO_DATE],
    ["a gift not in the disbursement", [item({ transactionId: "GONE" })], "2026-09-10", NOT_IN],
    ["a gift with no owner", [item({ transactionId: "UNOWNED" })], "2026-09-10", NO_OWNER],
    ["a fee item", [item(), fees()], "2026-09-10", OLD_FEES],
    ["an item with no account", [item({ accountId: undefined })], "2026-09-10", NO_ACCOUNT],
    ["an item with a blank account", [item({ accountId: "" })], "2026-09-10", NO_ACCOUNT],
    ["no items", [], "2026-09-10", NO_NET],
    ["a net of zero", [item(), item({ accountId: "70", amountCents: -1000 })], "2026-09-10", NO_NET],
    ["a net below zero", [item({ amountCents: -1 })], "2026-09-10", NO_NET],

    ["no date before a missing gift", [item({ transactionId: "GONE" })], null, NO_DATE],
    ["no date before a net of zero", [], null, NO_DATE],
    ["a missing gift before its fee item", [fees({ transactionId: "GONE" })], "2026-09-10", NOT_IN],
    ["a missing gift before its missing account", [item({ transactionId: "GONE", accountId: undefined })], "2026-09-10", NOT_IN],
    ["no owner before its fee item", [fees({ transactionId: "UNOWNED" })], "2026-09-10", NO_OWNER],
    ["no owner before its missing account", [item({ transactionId: "UNOWNED", accountId: undefined })], "2026-09-10", NO_OWNER],
    ["a fee item before its own missing account", [fees()], "2026-09-10", OLD_FEES],
    ["the first item's missing account before the next item's missing gift", [item({ accountId: undefined }), item({ transactionId: "GONE" })], "2026-09-10", NO_ACCOUNT],
    ["the first item's fee before the next item's missing owner", [fees(), item({ transactionId: "UNOWNED" })], "2026-09-10", OLD_FEES],
    ["an item's problem before a net below zero", [item({ amountCents: -1 }), item({ accountId: undefined, amountCents: 0 })], "2026-09-10", NO_ACCOUNT],
  ])("refuses %s", (_problem, items, date, reason) => {
    expect(build(items, date)).toEqual({ ok: false, reason });
  });

  it("nets items by kind, account and bucket, drops zero lines, and gives an organization-level gift no bucket", () => {
    const items = [
      item(),
      item({ amountCents: -200 }),
      item({ transactionId: "OTHER", amountCents: 300 }),
      item({ transactionId: "ORG", amountCents: 50 }),
      item({ type: "match", accountId: "61", amountCents: -25 }),
      item({ accountId: "70", amountCents: 75 }),
      item({ accountId: "70", amountCents: -75 }),
    ];
    expect(build(items)).toEqual({
      ok: true,
      deposit: {
        txnDate: "2026-09-10",
        netCents: 1125,
        bankRole: "BENEVITY_BANK",
        lines: [
          { accountId: "60", budgetOwnerId: 1, amountCents: 800, description: "Benevity donations" },
          { accountId: "60", budgetOwnerId: 2, amountCents: 300, description: "Benevity donations" },
          { accountId: "60", budgetOwnerId: null, amountCents: 50, description: "Benevity donations" },
          { accountId: "61", budgetOwnerId: 1, amountCents: -25, description: "Benevity matches" },
        ],
        memo: "Benevity disbursement D1",
      },
    });
  });
});
