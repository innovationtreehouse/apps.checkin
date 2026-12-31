import { describe, expect, it } from "vitest";
import { isReadingAction, OCR_FAILED_PREFIX, RECEIPT_AUDIT_ACTIONS } from "../../lib/auditActions";

describe("isReadingAction", () => {
  it.each(RECEIPT_AUDIT_ACTIONS)("%s counts as a reading action only if it starts with ocr_", (action) => {
    expect(isReadingAction(action)).toBe(action.startsWith("ocr_"));
  });

  it("counts a failed reading recorded with its kind", () => {
    expect(isReadingAction(`${OCR_FAILED_PREFIX}connection`)).toBe(true);
  });

  it("leaves out the machine's own events", () => {
    expect(isReadingAction("ocrFailed")).toBe(false);
  });
});
