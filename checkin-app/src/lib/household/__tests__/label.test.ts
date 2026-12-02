import { householdLabel } from "../label";

describe("householdLabel", () => {
  it("uses the household's name", () => {
    expect(householdLabel({ id: 7, name: "Rivera" })).toBe("Rivera");
  });
  it("falls back to the id when the name is missing or empty", () => {
    expect(householdLabel({ id: 7, name: null })).toBe("Household #7");
    expect(householdLabel({ id: 7 })).toBe("Household #7");
    expect(householdLabel({ id: 7, name: "" })).toBe("Household #7");
  });
});
