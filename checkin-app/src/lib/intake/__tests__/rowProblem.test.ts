import { intakeRowProblem } from "@/lib/intake/rowProblem";

describe("intakeRowProblem", () => {
  it.each([
    ["an email", { email: "kid@example.com" }],
    ["a date of birth", { dob: "2015-01-01" }],
    ["over 25", { over25: true }],
    ["allergies", { allergies: "bees" }],
    ["an id", { id: 4 }],
  ])("reports a row with %s and a blank name", (_detail, details) => {
    expect(intakeRowProblem({ name: "  ", ...details })).toBe("name_required");
    expect(intakeRowProblem({ name: "Sam", ...details })).toBeNull();
  });

  it("reports nothing for a wholly empty row, whitespace included", () => {
    expect(intakeRowProblem({ name: " ", email: " ", dob: "", over25: false, allergies: "  " })).toBeNull();
    expect(intakeRowProblem({ name: null, email: null, dob: null, allergies: null })).toBeNull();
  });
});
