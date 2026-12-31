/**
 * A receipt's line math for the server's intake flow and the receipt editor; the sum check itself
 * is @checkin/money's receiptMath. The receipt's printed figures are the record: a printed line
 * total may be its quantity × unit price rounded, and is never changed.
 */
import { type CurrencyCode, formatCents, lineRoundingAgrees, type MathLine, type StoredLine } from "@checkin/money";

export { receiptMath, type MathLine, type ReceiptCharges, type ReceiptMath, type StoredLine } from "@checkin/money";

/** Why a line's total does not add up, e.g. "Line 2: total $10.00 is not 3 × $3.30 ($9.90)". */
export function disagreementText(line: StoredLine, position: number, currency?: CurrencyCode): string {
  const cost = formatCents(Math.round(line.quantity * line.unitPriceCents), currency);
  return `Line ${position + 1}: total ${formatCents(line.totalPriceCents, currency)} is not ${line.quantity} × ${formatCents(line.unitPriceCents, currency)} (${cost})`;
}

/**
 * A line's total after an edit. The stored total, which may be the printed one, stands while it
 * still agrees with the line's quantity × unit price; otherwise it is that cost rounded to the cent.
 */
export function lineTotalAfterEdit(before: StoredLine, after: MathLine): number {
  if (after.quantity === before.quantity && after.unitPriceCents === before.unitPriceCents) return before.totalPriceCents;
  if (lineRoundingAgrees(before.totalPriceCents, after.quantity, after.unitPriceCents)) return before.totalPriceCents;
  return Math.round(after.quantity * after.unitPriceCents);
}
