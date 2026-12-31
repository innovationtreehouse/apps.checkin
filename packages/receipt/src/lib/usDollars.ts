/**
 * A receipt in another currency keeps its printed figures. Finance enters the dollar total the card
 * or bank charged, and everything after this library is sent that total split over its parts.
 */
import { allocateCents, type CurrencyCode, formatCents, type ReceiptCharges, type StoredLine } from "@checkin/money";
import { DEFAULT_CURRENCY } from "@checkin/receipt-types";

type Priced = { currency?: CurrencyCode; receiptTotalCents: number | null; usdTotalCents?: number | null };

/** A receipt's total in its own currency, with the dollars finance entered: "€100.00 ($108.40)". */
export function totalText(r: Priced): string {
  const printed = formatCents(r.receiptTotalCents, r.currency);
  return r.usdTotalCents == null ? printed : `${printed} (${formatCents(r.usdTotalCents)})`;
}

/** Reads a stored code as the payload schema does: trimmed, in capitals, and US dollars when blank. */
export const isForeign = (r: { currency: string }): boolean => (r.currency.trim().toUpperCase() || DEFAULT_CURRENCY) !== DEFAULT_CURRENCY;

/** Whether the receipt still needs finance to enter its dollar total. */
export const needsDollars = (r: { currency: string; usdTotalCents: number | null }): boolean => isForeign(r) && r.usdTotalCents === null;

/**
 * The receipt's lines and charges in US dollars: `usdTotalCents` split over them in proportion to
 * their printed amounts, so lines + shipping + tax + tip + fee − discount is that total exactly.
 * Each unit price is its line's dollars over its quantity, rounded, which the line check accepts.
 */
export function inUsDollars<L extends StoredLine>(printed: ReceiptCharges, lines: readonly L[], usdTotalCents: number): { charges: ReceiptCharges; lines: L[] } {
  const weights = [printed.shippingCents, printed.taxCents, printed.tipCents, printed.feeCents, -printed.discountCents, ...lines.map((l) => l.totalPriceCents)];
  const [shippingCents, taxCents, tipCents, feeCents, discount, ...lineTotals] = allocateCents(usdTotalCents, weights);
  return {
    // Subtracting from 0 keeps a discount of nothing 0 rather than -0.
    charges: { shippingCents, taxCents, tipCents, feeCents, discountCents: 0 - discount },
    lines: lines.map((l, i) => ({ ...l, totalPriceCents: lineTotals[i], unitPriceCents: Math.round(lineTotals[i] / l.quantity) })),
  };
}
