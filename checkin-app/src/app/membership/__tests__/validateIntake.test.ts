import { buildIntakePayload, mapServerFields, validateIntake } from "@/app/membership/membershipForm";

const filled = {
  address: { line1: "1 A St", line2: "", city: "Austin", state: "TX", postalCode: "78701" },
  emName: "Jo", emPhone: "512-555-1234", emEmail: "",
  primary: { name: "Pat", email: "", dob: "", over25: true, allergies: "" },
  hasSecondary: false,
  secondary: { id: undefined, name: "", email: "", dob: "", over25: false, allergies: "" },
  children: [] as { id?: number; name: string; email: string; dob: string; over25: boolean; allergies: string }[],
};
const member = (dob: string, over25: boolean) => ({ id: 4, name: "Sam", email: "", dob, over25, allergies: "" });

describe("validateIntake — ages", () => {
  it("asks the primary parent for a date of birth or over 25", () => {
    expect(validateIntake({ ...filled, primary: { ...filled.primary, over25: false } }).primaryAge).toBeDefined();
    expect(validateIntake(filled).primaryAge).toBeUndefined();
  });

  it("asks for a date of birth for a child with none", () => {
    expect(validateIntake({ ...filled, children: [member("", false)] }).childAges).toBeDefined();
  });

  it("accepts a non-lead adult on file as over 25 with no date of birth", () => {
    expect(validateIntake({ ...filled, children: [member("", true)] }).childAges).toBeUndefined();
  });
});

describe("a person with details but no name", () => {
  const blankChild = { name: "", email: "", dob: "", over25: false, allergies: "" };

  it.each([
    ["a date of birth", { dob: "2015-01-01" }],
    ["allergies", { allergies: "bees" }],
    ["a record on file", { id: 4 }],
  ])("asks for the name of a child with only %s, and sends the row", (_detail, details) => {
    const values = { ...filled, children: [{ ...blankChild, ...details }] };
    expect(validateIntake(values).childNames).toBe("Enter a name for each child.");
    expect(buildIntakePayload(values).children).toEqual([expect.objectContaining({ name: "", ...details })]);
  });

  it("ignores a wholly empty child row and doesn't send it", () => {
    const values = { ...filled, children: [blankChild] };
    expect(validateIntake(values)).toEqual({});
    expect(buildIntakePayload(values).children).toEqual([]);
  });

  it("asks for the name of a second guardian with only an age", () => {
    const values = { ...filled, hasSecondary: true, secondary: { ...filled.secondary, over25: true } };
    expect(validateIntake(values)).toEqual({ secondaryName: "Enter a name for the second parent / guardian." });
    expect(validateIntake({ ...values, hasSecondary: false })).toEqual({});
  });
});

describe("mapServerFields", () => {
  it("flags the household ages when the server reports memberAges", () => {
    expect(mapServerFields(["memberAges"]).childAges).toBeDefined();
  });
});
