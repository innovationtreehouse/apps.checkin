import { formFromPrefill } from "@/app/membership/membershipForm";

describe("formFromPrefill", () => {
  it("reads a member's and the household's absent lead-only fields as blank", () => {
    const form = formFromPrefill({
      household: { name: "Rivera", line1: "1 Elm St", city: "Springfield", state: "OR", postalCode: "97477" },
      primaryParent: { id: 5, name: "Lee" },
      secondaryParent: null,
      children: [{ id: 9, name: "Kit" }],
    });

    expect(form.emName).toBe("");
    expect(form.emPhone).toBe("");
    expect(form.emEmail).toBe("");
    expect(form.primary).toEqual({ id: 5, name: "Lee", email: "", dob: "", over25: false, allergies: "" });
    expect(form.children).toEqual([{ id: 9, name: "Kit", email: "", dob: "", over25: false, allergies: "" }]);
  });
});
