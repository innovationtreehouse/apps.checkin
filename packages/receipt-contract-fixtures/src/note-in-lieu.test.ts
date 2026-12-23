import { describe, it, expect } from "vitest";
import { CompletedReceiptSchema } from "@checkin/receipt-types";
import { FIXTURE_MANIFEST, loadRaw } from "./index";

const receipt = loadRaw(FIXTURE_MANIFEST.find((e) => e.id === "S1-completed-receipt/reimbursement-flagged")!) as Record<string, unknown>;

describe("CompletedReceipt.noteInLieuReason", () => {
  it("is optional: an ordinary receipt parses without one", () => {
    expect(CompletedReceiptSchema.parse(receipt)).not.toHaveProperty("noteInLieuReason");
  });

  it("carries the reason, trimmed", () => {
    expect(CompletedReceiptSchema.parse({ ...receipt, noteInLieuReason: " lost " }).noteInLieuReason).toBe("lost");
  });

  it.each(["", "  "])("refuses a blank reason (%j)", (noteInLieuReason) => {
    expect(CompletedReceiptSchema.safeParse({ ...receipt, noteInLieuReason }).success).toBe(false);
  });
});
