import { describe, expect, it } from "vitest";
import { OrgSettingsSchema } from "../../lib/schemas";

const accepts = (receiptAgeLimitDays: number) => OrgSettingsSchema.safeParse({ receiptAgeLimitDays }).success;

describe("the receipt age limit", () => {
  it("takes the largest number its column holds", () => {
    expect(accepts(2147483647)).toBe(true);
  });

  it.each([2147483648, 0, 1.5])("refuses %d", (days) => {
    expect(accepts(days)).toBe(false);
  });
});
