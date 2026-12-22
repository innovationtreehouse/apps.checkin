import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatItfa, fullyDepreciatedDate, parseItfa, seedCollision, type SeedColumns } from "../../lib/capital-register";

const row: SeedColumns = {
  parentAssetNumber: null,
  description: "Lathe",
  acquisitionDate: "2021-04-01",
  costCents: 120_000,
  depreciationYears: 7,
  sourceQbTxnId: "qb-1",
  sourceQbTxnEntity: "Bill",
};

describe("formatItfa", () => {
  it("pads to three digits and never shortens a longer number", () => {
    expect([2, 23, 99, 100, 1000].map(formatItfa)).toEqual(["ITFA002", "ITFA023", "ITFA099", "ITFA100", "ITFA1000"]);
  });

  it("reads one number back from any padding", () => {
    expect(["ITFA2", "ITFA02", "ITFA002", "itfa0002"].map(parseItfa)).toEqual([2, 2, 2, 2]);
  });
});

describe.each([
  ["UTC", 0],
  ["Australia/Lord_Howe", -660],
  ["America/Chicago", 360],
])("fullyDepreciatedDate in %s", (zone, offsetMinutes) => {
  const realTz = process.env.TZ;
  beforeEach(() => {
    process.env.TZ = zone;
  });
  afterEach(() => {
    if (realTz === undefined) delete process.env.TZ;
    else process.env.TZ = realTz;
  });

  it("runs in the zone it names", () => {
    expect(new Date("2026-12-22T00:00:00Z").getTimezoneOffset()).toBe(offsetMinutes);
  });

  it.each([
    ["12/22/2026", "2031-12-22"],
    ["2026-12-22", "2031-12-22"],
    ["Apr 1, 2021", "2026-04-01"],
    ["2/29/2024", "2029-03-01"],
    ["2024-02-29", "2029-03-01"],
    ["4/1/2021 11:30 PM", "2026-04-01"],
    ["2021-04-01T23:30:00", "2026-04-01"],
    ["2021-04-01T23:30:00Z", "2026-04-01"],
    ["2021-04-01T23:30:00-05:00", "2026-04-02"],
    ["Thu Apr 01 2021 23:30:00 GMT-0500", "2026-04-02"],
  ])("adds five years to %s", (acquired, expected) => {
    expect(fullyDepreciatedDate(acquired, 5)).toBe(expected);
  });

  it("is null for a missing or unreadable date", () => {
    expect([null, "", "unknown"].map((d) => fullyDepreciatedDate(d, 5))).toEqual([null, null, null]);
  });
});

describe("seedCollision", () => {
  it("lets an exact repeat of a seeded row through", () => {
    expect(seedCollision("ITFA001", { ...row, seeded: true }, row)).toBeNull();
  });

  it("refuses a number the app already issued, naming it", () => {
    expect(seedCollision("ITFA001", { ...row, seeded: false }, row)).toMatch(/^ITFA001 was already issued by the app/);
  });

  it("refuses a seeded number whose details differ, naming it", () => {
    expect(seedCollision("ITFA001", { ...row, seeded: true }, { ...row, costCents: 99 })).toMatch(/^ITFA001 was already issued and seeded/);
    expect(seedCollision("ITFA001", { ...row, seeded: true }, { ...row, description: "Drill press" })).not.toBeNull();
  });
});
