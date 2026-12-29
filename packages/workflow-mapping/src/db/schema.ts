import type { Equal, Expect } from "@checkin/lifecycle";
import type { RecognitionStatus as SharedRecognitionStatus } from "@checkin/receipt-types";
import { RecognitionStatus } from "../generated/prisma/enums";

export type {
  ReceivedReceipt,
  ReceivedReceiptLineStatus as ReceivedReceiptLineStatusRow,
  WorkflowAuditLog as WorkflowAuditLogRow,
} from "../generated/prisma/client";

// ── Enum arrays (runtime values used for validation) ──────────────────────────

export const receivedReceiptStateEnum = [
  "pending_review",
  "applying",
  "apply_failed",
  "resolved",
  "closed_by_hand",
] as const;
export type ReceivedReceiptState = (typeof receivedReceiptStateEnum)[number];

/** Lines are editable only before the receipt is sent to apply; the S5 remap edits only these. */
export const EDITABLE_RECEIPT_STATES: ReceivedReceiptState[] = ["pending_review"];

export const EDITABLE_RECEIPT_WHERE = { state: { in: EDITABLE_RECEIPT_STATES } };

/** The apply-failed queue: receipts that need a person. `applying` is listed apart, as in progress. */
export const APPLY_FAILED_QUEUE_STATES: ReceivedReceiptState[] = ["apply_failed"];

export { RecognitionStatus };
/** `@checkin/receipt-types` names the same values as the column. */
export type _RecognitionStatusesMatch = Expect<Equal<SharedRecognitionStatus, RecognitionStatus>>;

/** Why matching couldn't run, as the receipt page says it. */
export const MATCHING_PENDING_REASON = {
  catalog_unavailable: "the catalog was unavailable",
  catalog_settings: "of a catalog settings error",
  unexpected_error: "of an unexpected error",
} as const;
export type MatchingPendingReason = keyof typeof MATCHING_PENDING_REASON;

export const workflowAuditEventTypeEnum = [
  "receipt_created",
  "receipt_proceeded",
  "receipt_apply_started",
  "receipt_apply_succeeded",
  "receipt_apply_failed",
  "receipt_retry_started",
  "receipt_closed_by_hand",
  "receipt_applied_after_settle",
  "line_associated",
  "line_marked_non_inventory",
  "vendor_marked_non_inventory",
  "vendor_unmarked_non_inventory",
  "line_proposed",
  "line_remapped",
  "line_count_set",
  // Nothing writes it now; earlier rows still carry it.
  "line_edited_late",
  "provisional_rejected",
  "org_event_rejected",
  "auto_proceed_triggered",
  "matching_deferred",
  "line_matched",
  "matching_ran",
  "matching_gave_up",
] as const;
export type WorkflowAuditEventType = (typeof workflowAuditEventTypeEnum)[number];

export const AUDIT_EVENT_LABEL: Record<WorkflowAuditEventType, string> = {
  receipt_created: "Receipt received",
  receipt_proceeded: "Sent to apply",
  receipt_apply_started: "Apply started",
  receipt_apply_succeeded: "Apply succeeded",
  receipt_apply_failed: "Apply failed",
  receipt_retry_started: "Apply retried",
  receipt_closed_by_hand: "Closed by hand",
  receipt_applied_after_settle: "Applied after the receipt was settled",
  line_associated: "Line associated with catalog item",
  line_marked_non_inventory: "Line marked non-inventory",
  vendor_marked_non_inventory: "Vendor listed as non-inventory",
  vendor_unmarked_non_inventory: "Vendor removed from the non-inventory list",
  line_proposed: "New catalog item proposed for line",
  line_remapped: "Line moved to approved catalog item",
  line_count_set: "Stock count changed for line",
  line_edited_late: "Line edited after apply",
  provisional_rejected: "Proposed catalog item rejected",
  org_event_rejected: "Catalog event from another org skipped",
  auto_proceed_triggered: "Sent to apply automatically (every line mapped)",
  matching_deferred: "Matching pending: matching couldn't run",
  line_matched: "Line matched to catalog item",
  matching_ran: "Matching ran",
  matching_gave_up: "Matching stopped retrying after 5 days; map the lines by hand",
};

function isAuditEventType(eventType: string): eventType is WorkflowAuditEventType {
  return (workflowAuditEventTypeEnum as readonly string[]).includes(eventType);
}

/** The plain-word label for an audit event, or the raw code for one this library doesn't know. */
export function auditEventLabel(eventType: string): string {
  return isAuditEventType(eventType) ? AUDIT_EVENT_LABEL[eventType] : eventType;
}

export type NewWorkflowAuditEvent = {
  orgId: string;
  actorUserId: number | null;
  actorUsername?: string | null;
  eventType: WorkflowAuditEventType;
  receivedReceiptId?: number | null;
  lineStatusId?: number | null;
  fromState?: string | null;
  toState?: string | null;
  details?: string | null;
};
