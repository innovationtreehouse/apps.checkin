import type { Db } from "../db";
import type { ExpenseMove } from "../workflows/expense.machine";
import type { Actor } from "./workflow-engine";

/** Every named action an expense's audit row can carry. Stored rows hold these strings, so renaming one hides its past rows from queries. */
export const EXPENSE_AUDIT_ACTIONS = [
  "approval_cleared",
  "bucket_made_final",
  "exception_raised",
  "finance_assigned_exception",
  "finance_moved_line",
  "finance_rejected_exception",
  "line_item_approved",
  "line_item_approved_board_stand_in",
  "line_item_approved_org_level",
  "owner_assigned_one_time",
  "owner_assigned_permanent",
  "owner_auto_assigned_permanent",
  "board_authorization_recorded",
  "reimbursee_set",
  "reimbursee_vendor_set",
  "signoff",
  "signoff_kept_frozen",
  "signoff_voided",
  "submitter_confirmation_voided",
  "tax_approved",
  "financial_flow_started",
  "state_transition",
  "capital_designation_set",
  "capital_review_submitted",
  "depreciation_cycle_set",
  "flag_checked_off",
  "flag_updated",
  "hold_account_cleared",
  "hold_account_set",
  "hold_cleared",
  "hold_resubmitted",
  "qb_account_reresolved",
  "qb_ambiguous",
  "qb_book_requested",
  "qb_created",
  "qb_event_emitted",
  "qb_holds_created",
  "qb_holds_resolved",
  "qb_matched",
  "qb_needs_finance",
  "qb_not_test_data",
  "qb_outbox_cleared",
  "qb_post_failed",
  "qb_post_retried",
  "qb_processing_failed",
  "qb_resubmitted",
  "qb_settled_by_finance",
  "qb_skipped",
  "qb_skipped_backfill",
  "qb_test_data_refused",
  "qb_unbooked",
  "qb_unmatched",
  "test_data_set",
] as const;
/** A named action, or the machine's event on a move given no wording of its own. */
export type ExpenseAuditAction = (typeof EXPENSE_AUDIT_ACTIONS)[number] | ExpenseMove;

/** Every action an org-level audit row can carry. */
export const EXPENSE_ORG_AUDIT_ACTIONS = [
  "capital_asset_linked",
  "capital_asset_registered",
  "created",
  "deleted",
  "excluded",
  "owner_set",
  "updated",
] as const;
export type ExpenseOrgAuditAction = (typeof EXPENSE_ORG_AUDIT_ACTIONS)[number];

export interface AuditEntry {
  expenseId: string;
  action: ExpenseAuditAction;
  lineItemId?: number | null;
  fieldChanged?: string | null;
  valueBefore?: string | null;
  valueAfter?: string | null;
  notes?: string | null;
}

export async function writeAudit(db: Db, actor: Actor, entry: AuditEntry): Promise<void> {
  await db.expenseAuditLog.create({
    data: {
      expenseId: entry.expenseId,
      userId: actor.userId,
      username: actor.username ?? null,
      action: entry.action,
      lineItemId: entry.lineItemId ?? null,
      fieldChanged: entry.fieldChanged ?? null,
      valueBefore: entry.valueBefore ?? null,
      valueAfter: entry.valueAfter ?? null,
      notes: entry.notes ?? null,
    },
  });
}

export interface OrgAuditEntry {
  entityType: "account_mapping" | "qb_account" | "part_owner" | "capital_asset" | "qb_txn";
  entityId?: string | number | null;
  action: ExpenseOrgAuditAction;
  before?: unknown;
  after?: unknown;
}

const json = (v: unknown) => (v === undefined || v === null ? null : JSON.stringify(v));

/** One row in the org-level audit log, for FINANCE writes that belong to no single expense. */
export async function writeOrgAudit(db: Db, orgId: string, actor: Actor, entry: OrgAuditEntry): Promise<void> {
  await db.expenseOrgAuditLog.create({
    data: {
      orgId,
      actorUserId: actor.userId,
      actorUsername: actor.username ?? null,
      entityType: entry.entityType,
      entityId: entry.entityId != null ? String(entry.entityId) : null,
      action: entry.action,
      before: json(entry.before),
      after: json(entry.after),
    },
  });
}
