/**
 * A signed note in lieu of a lost receipt: a receipt with a reason and no file. A plain module, so
 * the page that shows a note for signing and the server that records the signature word it alike.
 */
import { formatCents } from "@checkin/money";

export const NOTE_PAYMENT_LABELS = {
  cash: "Cash",
  check: "Check",
  own_card: "The purchaser's own card",
  other: "Other",
  org_card: "The organization's card",
} as const;
export type NotePaymentType = keyof typeof NOTE_PAYMENT_LABELS;

/** Whether a receipt is a signed note: its reason is what makes it one. */
export const isNote = (r: { noteReason?: string | null }): boolean => r.noteReason != null;

export const isPaymentType = (value: string | null): value is NotePaymentType => value !== null && Object.hasOwn(NOTE_PAYMENT_LABELS, value);

/** What the purchaser declares by signing. */
export function noteStatement(needsReimbursement: boolean): string {
  const [paid, notRepaid] = needsReimbursement
    ? ["I paid for these items for the organization.", "I haven't been repaid for this purchase, and I haven't submitted it another way."]
    : ["I made this purchase for the organization with its card.", "I haven't submitted it another way."];
  return `${paid} The details above are true to the best of my knowledge. I don't have a receipt, for the reason given. ${notRepaid}`;
}

export interface NoteDetails {
  needsReimbursement: boolean;
  retailer: string | null;
  receiptDate: string | null;
  currency: string;
  shippingCents: number;
  taxCents: number;
  tipCents: number;
  feeCents: number;
  discountCents: number;
  receiptTotalCents: number | null;
  noteReason: string | null;
  notePaymentType: string | null;
}
export interface NoteLine {
  description: string;
  quantity: number;
  unitPriceCents: number;
  totalPriceCents: number;
}

/** The whole note as its purchaser reads and signs it. `lines` are in line order. */
export function noteText(note: NoteDetails, lines: NoteLine[], purchaser: string): string {
  const money = (cents: number | null) => formatCents(cents, note.currency);
  const extras = [
    ["Shipping", note.shippingCents],
    ["Tax", note.taxCents],
    ["Tip", note.tipCents],
    ["Fee", note.feeCents],
    ["Discount", note.discountCents],
  ] as const;
  return [
    `Purchaser: ${purchaser}`,
    `Store: ${note.retailer ?? ""}`,
    `Date: ${note.receiptDate ?? ""}`,
    ...lines.map((l) => `Item: ${l.description}, ${l.quantity} × ${money(l.unitPriceCents)} = ${money(l.totalPriceCents)}`),
    ...extras.flatMap(([label, cents]) => (cents ? [`${label}: ${money(cents)}`] : [])),
    `Total: ${money(note.receiptTotalCents)} ${note.currency}`,
    `Paid with: ${isPaymentType(note.notePaymentType) ? NOTE_PAYMENT_LABELS[note.notePaymentType] : (note.notePaymentType ?? "")}`,
    `Why there is no receipt: ${note.noteReason ?? ""}`,
    "",
    noteStatement(note.needsReimbursement),
  ].join("\n");
}
