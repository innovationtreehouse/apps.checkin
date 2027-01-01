/**
 * The name of every action a receipt audit row records. Rows are read back by name to decide
 * things, and Prisma takes any string in a filter, so a query checks its names against
 * `ReceiptAuditAction`. A plain module of types and names, so pages can import it.
 */
import type { FailureKind } from "@checkin/component-kit";
import type { ReceiptEvent } from "../workflows/receipt.machine";

export const RECEIPT_AUDIT_ACTIONS = [
  // Intake and reading
  "uploaded",
  "imported",
  "mail_intake",
  "reimbursee_named",
  "ocr_call",
  // Nothing writes this one; stored rows still carry it.
  "ocr_call_refunded",
  "ocr_allowance_reset",
  "ocr_read_one",
  "ocr_retry_started",
  "ocr_delayed",
  "ocr_complete",
  "ocr_result_refused",
  "ocr_failed",
  // Edits
  "field_edit",
  "line_added",
  "line_deleted",
  "resubmitted",
  "reimbursement_updated",
  "in_kind_updated",
  "usd_total_entered",
  "usd_total_cleared",
  "file_viewed",
  "file_rotated",
  "file_deleted",
  // Checks and decisions
  "flow_restarted",
  "pipeline_transition",
  "pipeline_failed",
  "submitter_review_confirmed",
  "submitter_reconfirmed",
  "submitter_confirmation_voided",
  "financial_approved",
  "decision_refused",
  "reject_financial",
  "rejection_acknowledged",
  "suspected_original_rejected",
  "discarded",
  "body_copy_discarded",
  "duplicate_cleared",
  "duplicate_pair_different",
  "duplicate_pair_copy_of",
  "duplicate_pair_undone",
  // Delivery
  "finalized",
  "pushed",
  "push_deferred",
  "push_failed",
  "donor_sync_failed",
  // Rows about mail, the ignore list and settings
  "mail_item_viewed",
  "mail_file_viewed",
  "mail_file_deleted",
  "mail_assigned",
  "mail_released",
  "mail_assign_refused",
  "mail_discarded",
  "mail_discard_refused",
  "mail_catch_up_started",
  "mail_replayed",
  "file_ignored",
  "file_unignored",
  "settings_updated",
] as const;

/** Starts the action of a failed reading; the failure's kind follows. */
export const OCR_FAILED_PREFIX = "ocr_failed:";

/** A named action, a failed reading by its kind, or the machine's event on a move given no wording of its own. */
export type ReceiptAuditAction = (typeof RECEIPT_AUDIT_ACTIONS)[number] | `${typeof OCR_FAILED_PREFIX}${FailureKind}` | ReceiptEvent;

const READING_ACTIONS: ReadonlySet<string> = new Set<string>([
  "ocr_call",
  "ocr_call_refunded",
  "ocr_allowance_reset",
  "ocr_read_one",
  "ocr_retry_started",
  "ocr_delayed",
  "ocr_complete",
  "ocr_result_refused",
  "ocr_failed",
] satisfies ReceiptAuditAction[]);

/** Whether an audit row's action is about reading the receipt. */
export const isReadingAction = (action: string): boolean => READING_ACTIONS.has(action) || action.startsWith(OCR_FAILED_PREFIX);
