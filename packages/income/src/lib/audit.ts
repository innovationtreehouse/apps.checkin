import type { Prisma } from "../generated/prisma/client";

export type TxClient = Prisma.TransactionClient;

/** Every action an income audit row can carry. Stored rows hold these strings, so renaming one hides its past rows from queries. */
export const INCOME_AUDIT_ACTIONS = [
  "reconciliation.expected",
  "reconciliation.expected_updated",
  "reconciliation.waiting",
  "reconciliation.needs_mapping",
  "reconciliation.opened",
  "reconciliation.matched",
  "reconciliation.matched_manually",
  "reconciliation.posted",
  "reconciliation.post_failed",
  "reconciliation.over_cap",
  "reconciliation.lost_claim",
  "reconciliation.orphan_entry",
  "reconciliation.note_cleared",
  "reconciliation.dismissed",
  "reconciliation.drift",
  "deposit.excluded",
  "item_category.set",
  "item_category.cleared",
  "settings.updated",
  "bucket.unusable",
  "bucket.restored",
  "bucket.alert_unsent",
] as const;
export type IncomeAuditAction = (typeof INCOME_AUDIT_ACTIONS)[number];

export interface AuditEntry {
  orgId: string;
  actorUserId: number | null;
  actorUsername?: string | null;
  action: IncomeAuditAction;
  entityType: string;
  entityId?: string | number | null;
  before?: unknown;
  after?: unknown;
  reason?: string | null;
  correlationId?: string | null;
}

export async function recordAudit(tx: TxClient, entry: AuditEntry): Promise<void> {
  await tx.incomeAuditLog.create({
    data: {
      orgId: entry.orgId,
      actorUserId: entry.actorUserId,
      actorUsername: entry.actorUsername ?? null,
      action: entry.action,
      entityType: entry.entityType,
      entityId: entry.entityId == null ? null : String(entry.entityId),
      before: entry.before === undefined ? null : JSON.stringify(entry.before),
      after: entry.after === undefined ? null : JSON.stringify(entry.after),
      reason: entry.reason ?? null,
      correlationId: entry.correlationId ?? null,
    },
  });
}
