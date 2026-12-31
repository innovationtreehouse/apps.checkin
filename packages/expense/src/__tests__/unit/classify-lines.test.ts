/** The QuickBooks account each expense line resolves to, or why it is held — pure, no database. */
import { describe, expect, it } from "vitest";
import type { AccountMapping } from "../../db/schema";
import type { CatalogInfo } from "../../lib/account-rules";
import { classifyLines } from "../../lib/rules/classifyLines";

const GTIN = "0012345678905";
const INFO: CatalogInfo = { gtin13: GTIN, category: "Tools", subcategory: "Lathes" };

const lineDefaults = {
  // Not a field the function names: a classified line carries the whole row.
  lineNumber: 7,
  partNumber: "P-1" as string | null,
  manufacturer: null as string | null,
  description: "Part",
  isDelayed: false,
  isCapital: false,
  nonInventory: false,
  manualQbAccount: null as string | null,
  totalPriceCents: 1000,
};
const line = (id: number, over: Partial<typeof lineDefaults> = {}) => ({ id, ...lineDefaults, ...over });

const rule = (id: number, over: Partial<AccountMapping> = {}): AccountMapping => ({
  id,
  orgId: "org-1",
  category: "*",
  subcategory: "*",
  partNumber: "*",
  isDelayed: null,
  isCapital: null,
  qbAccount: "600",
  ...over,
});

type Input = Parameters<typeof classifyLines>[0];
/** Classifies `lines`, by default each found in the connected catalog with one rule covering it. */
const classify = (lines: Input["lines"], over: Partial<Omit<Input, "lines">> = {}) =>
  classifyLines({
    lines,
    rules: [rule(1)],
    info: new Map(lines.map((l) => [l.id, INFO])),
    gtins: new Map(lines.map((l) => [l.id, GTIN])),
    catalogNotConnected: false,
    ...over,
  });

const NO_CATALOG = { info: new Map<number, CatalogInfo>(), gtins: new Map<number, string | null>() };
const NOT_IN_CATALOG = { category: null, subcategory: null };
const IN_CATALOG = { category: "Tools", subcategory: "Lathes" };

describe("classifyLines", () => {
  it.each([
    ["a matching rule", {}, {}],
    ["a missing catalog entry", {}, NO_CATALOG],
    ["no part number", { partNumber: null }, NO_CATALOG],
    ["a non-inventory line", { nonInventory: true }, NO_CATALOG],
  ])("resolves a line to its hand-set account over %s", (_, fields, over) => {
    const li = line(1, { ...fields, manualQbAccount: "700" });
    expect(classify([li], over)).toEqual({ resolved: [{ ...li, account: "700", ...NOT_IN_CATALOG }], conflicts: [] });
  });

  it.each([
    ["a GTIN, catalog connected", GTIN, false, `[{"_lookupContext":{"partNumber":"${GTIN}","isDelayed":true,"isCapital":false}}]`],
    ["a null GTIN, catalog connected", null, false, `[{"_lookupContext":{"partNumber":null,"isDelayed":true,"isCapital":false}}]`],
    ["no GTIN entry, catalog connected", undefined, false, `[{"_lookupContext":{"partNumber":null,"isDelayed":true,"isCapital":false}}]`],
    ["a GTIN, catalog not connected", GTIN, true, `[{"_lookupContext":{"partNumber":"${GTIN}","isDelayed":true,"isCapital":false,"catalogNotConnected":true}}]`],
    ["no GTIN entry, catalog not connected", undefined, true, `[{"_lookupContext":{"partNumber":null,"isDelayed":true,"isCapital":false,"catalogNotConnected":true}}]`],
  ])("holds a line with no catalog info as NO_MATCH: %s", (_, gtin, catalogNotConnected, json) => {
    const li = line(1, { isDelayed: true });
    const gtins = new Map<number, string | null>(gtin === undefined ? [] : [[1, gtin]]);
    const { resolved, conflicts } = classify([li], { info: new Map(), gtins, catalogNotConnected });
    expect(resolved).toEqual([]);
    expect(conflicts).toEqual([{ lineItem: li, reason: "NO_MATCH", matchedRows: expect.any(Array), ...NOT_IN_CATALOG }]);
    expect(JSON.stringify(conflicts[0].matchedRows)).toBe(json);
  });

  it.each([
    ["connected", false],
    ["not connected", true],
  ])("holds a line no rule matches as NO_MATCH with its category, catalog %s", (_, catalogNotConnected) => {
    const li = line(1, { isDelayed: true });
    const { resolved, conflicts } = classify([li], { rules: [rule(1, { category: "Food" })], catalogNotConnected });
    expect(resolved).toEqual([]);
    expect(conflicts).toEqual([{ lineItem: li, reason: "NO_MATCH", matchedRows: expect.any(Array), ...IN_CATALOG }]);
    expect(JSON.stringify(conflicts[0].matchedRows)).toBe(
      `[{"_lookupContext":{"category":"Tools","subcategory":"Lathes","partNumber":"${GTIN}","isDelayed":true,"isCapital":false}}]`,
    );
  });

  it("holds a line two rules match as MULTIPLE_MATCHES, carrying only the matching rules", () => {
    const li = line(1);
    const [first, other, second] = [rule(1), rule(2, { category: "Food" }), rule(3, { category: "Tools", qbAccount: "610" })];
    expect(classify([li], { rules: [first, other, second] })).toEqual({
      resolved: [],
      conflicts: [{ lineItem: li, reason: "MULTIPLE_MATCHES", matchedRows: [first, second], ...IN_CATALOG }],
    });
  });

  it.each([
    ["the one matching rule", {}, [rule(1), rule(2, { category: "Food", qbAccount: "610" })], "600"],
    ["a rule naming its exact GTIN over a wildcard one", {}, [rule(1), rule(2, { partNumber: GTIN, qbAccount: "630" })], "630"],
    ["the rule marked capital, for a capital line", { isCapital: true }, [rule(1), rule(2, { isCapital: true, qbAccount: "150" })], "150"],
  ])("resolves a line to %s", (_, fields, rules, account) => {
    const li = line(1, fields);
    expect(classify([li], { rules })).toEqual({ resolved: [{ ...li, account, ...IN_CATALOG }], conflicts: [] });
  });

  it("holds a capital line that only a rule not marked capital covers", () => {
    const { resolved, conflicts } = classify([line(1, { isCapital: true })]);
    expect(resolved).toEqual([]);
    expect(conflicts.map((c) => c.reason)).toEqual(["NO_MATCH"]);
  });

  describe.each([
    ["no part number", { partNumber: null }, "NO_PART_NUMBER"],
    ["non-inventory, no part number", { partNumber: null, nonInventory: true }, "NON_INVENTORY"],
    ["non-inventory, with a part number", { nonInventory: true }, "NON_INVENTORY"],
  ])("a line outside the catalog: %s", (_, fields, reason) => {
    const outside = line(1, fields);

    it("has no hold of its own beside a conflicting line", () => {
      const conflicting = line(2);
      const { resolved, conflicts } = classify([outside, conflicting], { info: new Map() });
      expect(resolved).toEqual([]);
      expect(conflicts.map((c) => [c.lineItem.id, c.reason])).toEqual([[2, "NO_MATCH"]]);
    });

    it(`is held as ${reason} beside only resolved lines`, () => {
      const { resolved, conflicts } = classify([outside, line(2), line(3, { partNumber: null, manualQbAccount: "700" })]);
      expect(resolved.map((r) => [r.id, r.account])).toEqual([[2, "600"], [3, "700"]]);
      expect(conflicts).toEqual([{ lineItem: outside, reason, matchedRows: [], ...NOT_IN_CATALOG }]);
    });
  });

  it("keeps the lines' order in both lists", () => {
    const lines = [line(5), line(2), line(9, { manualQbAccount: "700" }), line(1), line(4)];
    const info = new Map([[5, INFO], [4, INFO]]);
    const { resolved, conflicts } = classify(lines, { info });
    expect(resolved.map((r) => r.id)).toEqual([5, 9, 4]);
    expect(conflicts.map((c) => c.lineItem.id)).toEqual([2, 1]);
  });

  it("keeps the order of the lines held outside the catalog", () => {
    const { conflicts } = classify([line(5, { nonInventory: true }), line(2), line(3, { partNumber: null }), line(1, { nonInventory: true })]);
    expect(conflicts.map((c) => [c.lineItem.id, c.reason])).toEqual([[5, "NON_INVENTORY"], [3, "NO_PART_NUMBER"], [1, "NON_INVENTORY"]]);
  });

  it("gives two empty lists for an expense with no lines", () => {
    expect(classify([])).toEqual({ resolved: [], conflicts: [] });
  });
});
