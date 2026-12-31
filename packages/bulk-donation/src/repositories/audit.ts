import type { DbOrTx } from "../db";
import { IN_KIND_EVENT_TYPES } from "../components/inKindEvents";

export type EntityType =
  | "disbursement"
  | "transaction"
  | "account_map"
  | "uploaded_file"
  | "comment_rule"
  | "in_kind"
  | "manual_in_kind"
  | "donation_org_settings";

/** Every event the library records. Stored rows hold these strings, so renaming one hides its past rows from queries. */
export const WORKFLOW_EVENT_TYPES = [
  ...IN_KIND_EVENT_TYPES,
  "ACCOUNT_MAP_CREATED",
  "ACCOUNT_MAP_UPDATED",
  "ACCOUNT_MAP_DELETED",
  "COMMENT_RULE_DELETED",
  "FILE_UPLOADED",
  "FILE_BLOB_DELETED",
  "OWNER_ASSIGNED",
  "ORG_LEVEL_MARKED",
  "HOLD_CREATED",
  "HOLD_RELEASED",
  "HOLD_RESOLVED",
  "HOLD_RESUBMITTED",
  "STATE_TRANSITION",
  "DISBURSEMENT_COMPLETED",
  "DEPOSIT_HANDOVER_RAISED",
  "SETTINGS_UPDATED",
  "IN_KIND_QB_SWITCHED_ON",
] as const;
export type WorkflowEventType = (typeof WORKFLOW_EVENT_TYPES)[number];

export interface WorkflowEventInput {
  orgId: string;
  disbursementId?: string | null;
  entityType: EntityType;
  entityId?: string | number | null;
  eventType: WorkflowEventType;
  actorUserId?: number | null;
  actorUsername?: string | null;
  correlationId?: string | null;
  payload?: unknown;
}

export async function recordEvent(handle: DbOrTx, e: WorkflowEventInput): Promise<{ id: number; occurredAt: Date }> {
  return handle.workflowEvent.create({
    select: { id: true, occurredAt: true },
    data: {
      orgId: e.orgId,
      disbursementId: e.disbursementId ?? null,
      entityType: e.entityType,
      entityId: e.entityId != null ? String(e.entityId) : null,
      eventType: e.eventType,
      actorUserId: e.actorUserId ?? null,
      actorUsername: e.actorUsername ?? null,
      correlationId: e.correlationId ?? null,
      payload: e.payload !== undefined ? JSON.stringify(e.payload) : null,
      occurredAt: new Date(),
    },
  });
}
