"use client";
import { clearError, createClient, errorMessage, request, showError, showSuccess, useViewer } from "@checkin/component-ui";
import type { CurrencyCode } from "@checkin/money";
import type { PurchaseOutcomeView } from "../lib/purchaseOutcome";

/**
 * Client fetch helpers. Every receipt read and write goes through the host's routes under
 * /api/receipts; the routes gate and narrow server-side, so the client uses the caller's roles
 * only to decide which controls to show.
 */
export const BASE = "/api/receipts";

export const { api, useLoad } = createClient(BASE);

/** Multipart upload; the browser sets the boundary header. */
export function upload<T>(form: FormData): Promise<T> {
  return request<T>(`${BASE}/upload`, { method: "POST", body: form });
}

/** What a saved step that ran the intake flow shows when the flow failed after it. */
export const FLOW_FAILED_MESSAGE = "The receipt's next step failed. It is listed under Problems, where finance can restart it.";

/** The red chip for a step that saved and whose intake flow then left the receipt in `flow_error`. */
export function showFlowFailed(success: string): void {
  showError(FLOW_FAILED_MESSAGE, { title: `${success}, but the next step failed` });
}

/** What a send that did not deliver the receipt shows. Nothing sends a receipt again by itself. */
export const NOT_DELIVERED_MESSAGE = "This receipt is still waiting to be sent, and stays that way until someone sends it again.";

/**
 * Sends a write, toasts the outcome, and reports whether it succeeded.
 * A failure stays on screen until dismissed, titled `failed` with the server's reason below it.
 * With `runsFlow`, a saved write that answers with the receipt in `flow_error` raises the red
 * flow-failed chip in place of the green one. An answer of `pushed: false` raises the `failed` chip
 * and still returns true, so the page reloads what the attempt recorded. A later delivery clears either red
 * chip. Chips are keyed by path and `failed`, since different actions share a path.
 */
export async function send(path: string, method: string, body: unknown, success: string, failed: string, { runsFlow = false } = {}): Promise<boolean> {
  const key = `${path} ${failed}`;
  try {
    const answer = await api<{ state?: string; pushed?: boolean } | null>(path, { method, body: JSON.stringify(body) });
    if (answer?.pushed) clearError(key);
    if (answer?.pushed === false) showError(NOT_DELIVERED_MESSAGE, { key, title: failed });
    else if (runsFlow && answer?.state === "flow_error") showFlowFailed(success);
    else showSuccess(success);
    return true;
  } catch (err) {
    showError(errorMessage(err), { key, title: failed });
    return false;
  }
}

/** The viewer's finance roles. */
export function useRoles(): { isFinance: boolean; isBoard: boolean } {
  const viewer = useViewer();
  return { isFinance: viewer?.isFinance === true, isBoard: viewer?.isBoardMember === true };
}

export { errorMessage, type Loaded } from "@checkin/component-ui";

/** A receipt row as the routes return it (fields the caller's view does not grant are absent). */
export interface ReceiptListRow {
  id: string;
  uploadedAt: string;
  uploadedByUserId: number;
  retailer: string | null;
  receiptDate: string | null;
  /** Checked when a receipt is saved; nothing checks the stored code again before it gets here. */
  currency?: CurrencyCode;
  receiptTotalCents: number | null;
  /** The dollar total finance entered on a receipt in another currency. */
  usdTotalCents?: number | null;
  state: string;
  needsReimbursement: boolean;
  isInKind: boolean;
  validationNotes?: string | null;
  pushedAt?: string | null;
  /** `statusUnavailable`: QuickBooks could not say whether it was paid. */
  reimbursement?: { paidOn: string | null; statusUnavailable?: boolean } | null;
  complete?: boolean;
  reimburseePersonId?: number | null;
  /** On a stuck receipt: when its step first failed, and, on its own page for finance, the latest error. */
  lastPushFailedAt?: string | null;
  lastError?: string | null;
  duplicateFlaggedAt?: string | null;
  /** On a receipt rejected as a copy, in finance's views: the receipt kept in its place. */
  copyOfId?: string | null;
  copyOfLabel?: string | null;
  /** In the uploader's views: a rejected receipt they have not yet acknowledged. */
  rejectionUnacknowledged?: boolean;
  /** On a finalized receipt in the uploader's views: where its purchase stands downstream. */
  purchaseOutcome?: PurchaseOutcomeView;
}

/** A reimbursement waiting for the caller's confirmation, as the person reimbursed or a Board member on their behalf. */
export interface ReceiptConfirmation {
  id: string;
  state: string;
  retailer: string | null;
  receiptDate: string | null;
  /** Checked when a receipt is saved; nothing checks the stored code again before it gets here. */
  currency: CurrencyCode;
  shippingCents: number;
  taxCents: number;
  tipCents: number;
  feeCents?: number;
  discountCents: number;
  receiptTotalCents: number | null;
  usdTotalCents?: number | null;
  onBehalf: boolean;
  /** The fields of the finance change that cleared the last confirmation; empty when none was given. */
  changedFields: string[];
  lineItems: Array<{ id: number; lineNumber: number; description: string; quantity: number; unitPriceCents: number; totalPriceCents: number; isDelayed: boolean }>;
}

export { isDiscardedDuplicate, receiptStateLabel, STATE_LABELS } from "../lib/stateLabels";
export { latestOutcome, outcomeSteps, type OutcomeStep, type PurchaseOutcomeView } from "../lib/purchaseOutcome";
