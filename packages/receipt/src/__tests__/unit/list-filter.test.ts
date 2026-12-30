import { describe, expect, it } from "vitest";
import { listFilterWhere, parseListFilter } from "../../lib/listFilter";

const parse = (query: string) => parseListFilter(new URLSearchParams(query));

describe("parseListFilter", () => {
  it("reads no filter as every receipt", () => {
    expect(parse("")).toEqual({ state: undefined });
  });

  it("reads a state", () => {
    expect(parse("state=submitter_review")).toEqual({ state: "submitter_review" });
  });

  it.each([
    ["0", false],
    ["1", true],
  ])("reads pushed=%s", (value, pushed) => {
    expect(parse(`state=receipt_finalized&pushed=${value}`)).toEqual({ state: "receipt_finalized", pushed });
  });

  it("ignores an empty pushed", () => {
    expect(parse("state=receipt_finalized&pushed=")).toEqual({ state: "receipt_finalized" });
  });

  it("refuses any other pushed value with a 400 naming it", () => {
    expect(() => parse("pushed=no")).toThrow(expect.objectContaining({ status: 400, message: 'pushed must be 0 or 1, not "no"' }));
  });

  it("reads the search fields, trimming the retailer and dropping empty ones", () => {
    expect(parse("retailer=+Acme+&from=2026-01-01&to=2026-01-31&minCents=0&maxCents=5000&state=")).toEqual({
      state: undefined,
      retailer: "Acme",
      from: "2026-01-01",
      to: "2026-01-31",
      minCents: 0,
      maxCents: 5000,
    });
    expect(parse("retailer=+&from=&minCents=")).toEqual({ state: undefined });
  });

  it.each(["from=1/2/2026", "to=2026-1-2"])("refuses a date that is not YYYY-MM-DD: %s", (q) => {
    expect(() => parse(q)).toThrow(expect.objectContaining({ status: 400 }));
  });

  it.each(["minCents=-1", "maxCents=12.5", "minCents=ten"])("refuses a total that is not whole cents: %s", (q) => {
    expect(() => parse(q)).toThrow(expect.objectContaining({ status: 400 }));
  });

  it("pages only when asked, as skip and take", () => {
    expect(parse("").paging).toBeUndefined();
    expect(parse("page=3&limit=20").paging).toEqual({ skip: 40, take: 20 });
  });
});

describe("listFilterWhere", () => {
  it("scopes to the org alone with no filter", () => {
    expect(listFilterWhere("org1", {})).toEqual({ orgId: "org1" });
  });

  it("narrows to one state", () => {
    expect(listFilterWhere("org1", { state: "discarded" })).toEqual({ orgId: "org1", details: { stage: "discarded" } });
  });

  it("matches no row for a state the machine does not name, rather than sending it to the enum column", () => {
    expect(listFilterWhere("org1", { state: "archived" })).toEqual({ orgId: "org1", details: { stage: { in: [] } } });
  });

  it("keeps finalized receipts that never reached receiving", () => {
    expect(listFilterWhere("org1", { state: "receipt_finalized", pushed: false })).toEqual({
      orgId: "org1",
      details: { stage: "receipt_finalized" },
      pushedAt: null,
    });
  });

  it("narrows the details by retailer, date and total together", () => {
    expect(listFilterWhere("org1", { state: "rejected", retailer: "acme", from: "2026-01-01", to: "2026-01-31", minCents: 100, maxCents: 200 })).toEqual({
      orgId: "org1",
      details: {
        stage: "rejected",
        retailer: { contains: "acme", mode: "insensitive" },
        receiptDate: { gte: "2026-01-01", lte: "2026-01-31" },
        receiptTotalCents: { gte: 100, lte: 200 },
      },
    });
  });

  it("leaves an open end of a range open", () => {
    expect(listFilterWhere("org1", { to: "2026-01-31", minCents: 100 })).toEqual({
      orgId: "org1",
      details: { receiptDate: { lte: "2026-01-31" }, receiptTotalCents: { gte: 100 } },
    });
  });

  it("keeps receipts that reached receiving", () => {
    expect(listFilterWhere("org1", { pushed: true })).toEqual({ orgId: "org1", pushedAt: { not: null } });
  });
});
