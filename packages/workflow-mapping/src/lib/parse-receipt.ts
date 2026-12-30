import { CompletedReceiptSchema, type CompletedReceipt } from "@checkin/receipt-types";
import { lineQuantities } from "./stock-count";
import { UNREADABLE_RECEIPT_ERRORS } from "./unreadable-receipt";

export type ParseStoredReceiptResult =
  | { ok: true; receipt: CompletedReceipt }
  | { ok: false; error: string };

/**
 * Guarded parse of a stored receipt's JSON column. Corrupt stored data is a
 * data-integrity signal, not a client error, so callers should log the failure
 * server-side and surface a clean 422 rather than letting JSON.parse / Zod throw
 * and 500 with a stack trace.
 */
export function parseStoredReceipt(receiptJson: string): ParseStoredReceiptResult {
  let raw: unknown;
  try {
    raw = JSON.parse(receiptJson);
  } catch {
    return { ok: false, error: UNREADABLE_RECEIPT_ERRORS.notJson };
  }

  const result = CompletedReceiptSchema.safeParse(raw);
  if (!result.success) {
    return { ok: false, error: UNREADABLE_RECEIPT_ERRORS.invalid };
  }

  return { ok: true, receipt: result.data };
}

/** A stored receipt's quantities by receiptLineItemId; empty when it can't be read, which the push then reports. */
export function storedQuantities(receiptJson: string): Map<number, number> {
  const parsed = parseStoredReceipt(receiptJson);
  return lineQuantities(parsed.ok ? parsed.receipt.lineItems : []);
}
