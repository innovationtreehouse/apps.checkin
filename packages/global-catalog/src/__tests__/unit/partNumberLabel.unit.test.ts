import { describe, expect, it } from "vitest";
import { partNumberLabel } from "../../components/viewTypes";

describe("partNumberLabel()", () => {
  it.each([
    ["Store part #", { retailer: "Yard", manufacturer: null }],
    ["Store part #", { retailer: "Yard", manufacturer: "Acme" }],
    ["Mfr part #", { retailer: null, manufacturer: "Acme" }],
    ["Part #", { retailer: null, manufacturer: null }],
  ])("is %s for %j", (label, ref) => {
    expect(partNumberLabel(ref)).toBe(label);
  });
});
