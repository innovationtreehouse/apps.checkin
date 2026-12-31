export type { LineItemApprovalStatus } from "@checkin/receipt-types";

export type ExpenseState =
  | "pending"
  | "assign_ownership"
  | "owner_approval"
  | "capital_review"
  | "set_depreciation_cycle"
  | "qb_pending"
  | "qb_on_hold"
  | "qb_error"
  | "qb_complete"
  | "qb_skipped"
  | "rejected";

export {
  LineItemOwnerApprovalStatus,
  ExpenseHoldStatus,
  ProvisionalItemMapStatus,
  ExpenseProvisionalResolutionKind,
  ReceivedExpensePayloadStatus,
  ExpenseReceivedOrgEventStatus,
  CapitalAssetStatus,
} from "../generated/prisma/enums";

export type {
  ExpenseOrgSettings,
  Expense,
  ExpenseLineItem,
  LineItemOwnerApproval,
  AccountMapping,
  ExpenseHold,
  ExpenseEvent,
  ExpenseQbAccount,
  ExpenseAuditLog,
  PartOwnerMap,
  ProvisionalItemMap,
  ExpenseProvisionalResolution,
  ExpenseReceivedOrgEvent,
  ReceivedExpensePayload,
  CapitalAsset,
  ExpenseQbMatchExclusion,
  ExpenseLineSignoff,
  ExpenseFlag,
} from "../generated/prisma/client";

import type { Prisma } from "../generated/prisma/client";
import type { ExpenseAuditAction } from "../lib/audit";

export type NewExpense = Prisma.ExpenseUncheckedCreateInput;
export type NewExpenseLineItem = Prisma.ExpenseLineItemUncheckedCreateInput;
export type NewExpenseAuditLog = Omit<Prisma.ExpenseAuditLogUncheckedCreateInput, "action"> & { action: ExpenseAuditAction };
export type NewAccountMapping = Prisma.AccountMappingCreateInput;
export type NewExpenseQbAccount = Prisma.ExpenseQbAccountCreateInput;
export type NewProvisionalItemMap = Prisma.ProvisionalItemMapCreateInput;
export type NewProvisionalResolution = Prisma.ExpenseProvisionalResolutionCreateInput;
export type NewReceivedExpensePayload = Prisma.ReceivedExpensePayloadUncheckedCreateInput;
