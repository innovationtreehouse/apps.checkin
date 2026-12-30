/**
 * Nav descriptors for the receipt screens. The library declares them; the host
 * places them. `RECEIPT_SUBMITTER_NAV` is "My receipts" (anyone who may upload);
 * `RECEIPT_FINANCE_NAV` is the finance side's searchable list of every receipt and its settings (the host's Finance review hosts the
 * queue); `RECEIPT_MAIL_NAV` is the held-mail queue, FINANCE only.
 */
import type { ReceiptState } from "@checkin/receipt-types";

export interface ReceiptNavLink {
  name: string;
  href: string;
  /** Emoji icon (the host's SectionTabs render an emoji string). */
  icon: string;
}

/** States only the uploader can move a receipt out of: they fix it, confirm it, or read it again. */
export const SUBMITTER_ACTION_STATES: readonly ReceiptState[] = ["validation_failed", "submitter_review", "ocr_failed"];

export const RECEIPT_SUBMITTER_NAV: readonly ReceiptNavLink[] = [
  { name: "My receipts", href: "/receipts", icon: "🧾" },
  { name: "Upload", href: "/receipts/upload", icon: "📤" },
];

/** Reimbursements waiting for the caller's confirmation: anyone named as reimbursee, or the Board for one with no account. */
export const RECEIPT_CONFIRM_NAV: ReceiptNavLink = { name: "To confirm", href: "/receipts/confirm", icon: "✅" };

export const RECEIPT_FINANCE_NAV: readonly ReceiptNavLink[] = [
  { name: "All receipts", href: "/receipts/all", icon: "🗂️" },
  { name: "Receipt settings", href: "/receipts/settings", icon: "⚙️" },
];

export const RECEIPT_MAIL_NAV: readonly ReceiptNavLink[] = [{ name: "Incoming receipt queue", href: "/receipts/mail", icon: "📬" }];

export { heldMailDiscardLine, unprocessedMailExpiryLine } from "./lib/mailWarnings";

/** The host's nav counts key for held mail the daily run discards within the warning window. */
export const HELD_MAIL_DISCARD_SOON_COUNT_KEY = "heldMailDiscardSoon";

/** The host's nav counts key for captured emails whose stored copy expires unprocessed within the warning window. */
export const UNPROCESSED_MAIL_EXPIRY_SOON_COUNT_KEY = "unprocessedMailExpirySoon";

/** States only FINANCE can move a receipt out of: it approves, clears a duplicate, or restarts the flow. */
export const FINANCE_ACTION_STATES: readonly ReceiptState[] = ["financial_review", "duplicate_flagged", "flow_error"];

/** The host's nav counts key for one FINANCE queue, e.g. `awaitingFinance:flow_error`. */
export const financeQueueCountKey = (state: string): string => `awaitingFinance:${state}`;
