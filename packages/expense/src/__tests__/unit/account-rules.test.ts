import { describe, expect, it } from "vitest";
import type { AccountMapping } from "../../db/schema";
import { matchingRules } from "../../lib/account-rules";

const GTIN = "0012345678905";
const INFO = { gtin13: GTIN, category: "Tools", subcategory: "Lathes" };
const BOUGHT = { isDelayed: false, isCapital: false };
const CAPITAL = { isDelayed: false, isCapital: true };

let nextId = 1;
const rule = (over: Partial<AccountMapping>): AccountMapping => ({
  id: nextId++,
  orgId: "org-1",
  category: "*",
  subcategory: "*",
  partNumber: "*",
  isDelayed: null,
  isCapital: null,
  qbAccount: "600",
  ...over,
});
const accounts = (rules: AccountMapping[]) => rules.map((r) => r.qbAccount);

describe("matchingRules", () => {
  it("matches a capital line to no rule when only unmarked rules cover it", () => {
    expect(matchingRules([rule({}), rule({ category: "Tools", partNumber: GTIN })], INFO, CAPITAL)).toEqual([]);
  });

  it("matches a capital line to the rule marked capital, over an unmarked rule naming its exact part", () => {
    const rules = [rule({ partNumber: GTIN, qbAccount: "610" }), rule({ isCapital: true, qbAccount: "150" })];
    expect(accounts(matchingRules(rules, INFO, CAPITAL))).toEqual(["150"]);
  });

  it("keeps a non-capital line's matches: unmarked rules, the exact part first, never a rule marked capital", () => {
    const rules = [rule({ qbAccount: "600" }), rule({ isCapital: true, qbAccount: "150" }), rule({ isCapital: false, qbAccount: "620" })];
    expect(accounts(matchingRules(rules, INFO, BOUGHT))).toEqual(["600", "620"]);
    expect(accounts(matchingRules([...rules, rule({ partNumber: GTIN, qbAccount: "630" })], INFO, BOUGHT))).toEqual(["630"]);
  });
});
