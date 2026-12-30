import { describe, expect, it } from "vitest";
import { day } from "../../lib/describeReceipt";
import { describeReceipt } from "../../lib/duplicateGroup";

describe("day", () => {
  it("reads an evening moment as the zone's day, not the UTC day", () => {
    expect(day(new Date("2026-12-23T01:30:00Z"), "America/Chicago")).toBe("22 Dec");
  });
});

describe("describeReceipt", () => {
  it("groups thousands in the total", () => {
    expect(describeReceipt({ retailer: "Home Depot", receiptDate: "2026-10-03", receiptTotalCents: 123456, currency: "USD" })).toBe("Home Depot, 3 Oct, $1,234.56");
  });

  it("shows the total in the receipt's own currency", () => {
    expect(describeReceipt({ retailer: "Home Depot", receiptDate: "2026-10-03", receiptTotalCents: 123456, currency: "EUR" })).toBe("Home Depot, 3 Oct, €1,234.56");
  });

  it("leaves out a missing total", () => {
    expect(describeReceipt({ retailer: null, receiptDate: null, receiptTotalCents: null, currency: "USD" })).toBe("Receipt");
  });
});
