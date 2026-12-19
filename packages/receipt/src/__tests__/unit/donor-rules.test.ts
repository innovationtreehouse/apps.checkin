import { describe, expect, it } from "vitest";
import { DONOR_NAME_MAX, InKindDonorSchema } from "@checkin/receipt-types";
import { DonorInputSchema } from "../../lib/schemas";
import { InKindDonorSchema as SentDonorSchema } from "../../contract";

const long = "x".repeat(DONOR_NAME_MAX + 1);
const EMAIL = { email: "jane@example.org", noEmail: false };
const donors = [
  { firstName: "Jane", lastName: "Doe", companyName: null, ...EMAIL },
  { firstName: " Jane ", lastName: "Doe", companyName: " Acme ", ...EMAIL },
  { firstName: "", lastName: "Doe", companyName: null, ...EMAIL },
  { firstName: "Jane", lastName: "   ", companyName: null, ...EMAIL },
  { firstName: long, lastName: "Doe", companyName: null, ...EMAIL },
  { firstName: "Jane", lastName: "Doe", companyName: "c".repeat(201), ...EMAIL },
  { firstName: "Jane", lastName: "Doe", companyName: null, email: " Jane@Example.ORG ", noEmail: false },
  { firstName: "Jane", lastName: "Doe", companyName: null, email: null, noEmail: true },
  { firstName: "Jane", lastName: "Doe", companyName: null, email: null, noEmail: false },
  { firstName: "Jane", lastName: "Doe", companyName: null, email: "jane@example.org", noEmail: true },
  { firstName: "Jane", lastName: "Doe", companyName: null, email: "not-an-address", noEmail: false },
];

describe("X13 donor rules", () => {
  it("the sender checks the donor with the shared schema", () => {
    expect(SentDonorSchema).toBe(InKindDonorSchema);
  });

  it.each(donors)("upload accepts a typed donor exactly when donations would: %o", (donor) => {
    const atInput = DonorInputSchema.safeParse(donor);
    const atCallee = InKindDonorSchema.safeParse(donor);
    expect(atInput.success).toBe(atCallee.success);
    if (atInput.success && atCallee.success) expect(atInput.data).toEqual(atCallee.data);
  });
});
