// Re-export Prisma-generated model types under their original names.
// Workflow machines and other consumers import enum types from here.
export type {
  Location,
  OrgItem,
  InventoryLog,
  LocationLog,
  ReceiveQueue,
  InventoryProvisionalItem,
  InventoryProvisionalResolution,
  InventoryMergeConflict,
  InventoryReceivedOrgEvent,
  ProvisionalItemLog,
  ReceivedInventoryDelta,
} from "../../generated/prisma/client";

// Each list is the source of its type; the columns themselves store plain strings.
export const inventoryChangeTypeEnum = ["manual", "automatic", "received", "side_effect"] as const;
export type InventoryChangeType = (typeof inventoryChangeTypeEnum)[number];

export const mergeConflictTypeEnum = ["uom_mismatch"] as const;
export type MergeConflictType = (typeof mergeConflictTypeEnum)[number];

export {
  InventoryProvisionalItemStatus,
  InventoryProvisionalResolutionKind,
  InventoryMergeConflictStatus,
  InventoryReceivedOrgEventStatus,
  ReceivedInventoryDeltaStatus,
} from "../../generated/prisma/enums";
