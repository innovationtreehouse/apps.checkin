import { describe, expect, it } from "vitest";
import { formatItfa, parseItfa, seedCollision, type SeedColumns } from "../../lib/capital-register";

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
