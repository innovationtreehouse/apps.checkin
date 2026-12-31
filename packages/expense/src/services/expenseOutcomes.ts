// Receipt callee: what happened to each receipt's expense, for its uploader and reimbursee.
import { LineItemOwnerApprovalStatus, type ExpenseQbMatchState } from "../generated/prisma/enums";
import { z } from "zod";
import type { ExpenseOutcomeStatus, ExpenseOutcomes } from "../contract";
import { db } from "../db";
import type { ExpenseAuditAction } from "../lib/audit";
import { getOrgId } from "../runtime";
import type { SkipInput } from "./qbMatchService";

const idsSchema = z.array(z.string().min(1));

const WITH_FINANCE: ReadonlySet<string> = new Set(["capital_review", "set_depreciation_cycle", "qb_pending", "qb_on_hold", "qb_error"]);

/** The audited value of a skip whose expense is already in QuickBooks. */
const BOOKED_BY_HAND: `SKIPPED:${SkipInput["basis"]}` = "SKIPPED:booked_by_hand";

interface OutcomeFacts {
  state: string;
  qbMatchState: ExpenseQbMatchState;
  /** What finance's latest skip recorded: `SKIPPED:<basis>`, or a bare `SKIPPED` with no basis. */
  skippedAs: string | null;
  backfill: boolean;
  needsReimbursement: boolean;
  approvals: { status: string; notes: string | null }[];
  unconfirmedLines: number;
}

export function expenseOutcomeOf(e: OutcomeFacts): { status: ExpenseOutcomeStatus; notes: string[] } {
  if (e.state === "rejected") {
    const notes = e.approvals.filter((a) => a.status === LineItemOwnerApprovalStatus.rejected && a.notes?.trim()).map((a) => a.notes!.trim());
    return { status: "line_rejected", notes };
  }
  const status: ExpenseOutcomeStatus =
    e.state === "qb_complete"
      ? e.qbMatchState === "SKIPPED" && e.skippedAs !== BOOKED_BY_HAND
        ? "not_posted"
        : "complete"
      : e.state === "qb_skipped"
        ? "backfill"
        : e.needsReimbursement && !e.backfill && e.unconfirmedLines > 0
          ? "awaiting_confirmation"
          : e.approvals.some((a) => a.status === LineItemOwnerApprovalStatus.exception_raised)
            ? "exception"
            : WITH_FINANCE.has(e.state)
              ? "with_finance"
              : "awaiting_approval";
  return { status, notes: [] };
}

export const expenseOutcomes: ExpenseOutcomes = {
  async forReceipts(receiptIds) {
    const ids = idsSchema.parse(receiptIds);
    if (ids.length === 0) return new Map();
    const expenses = await db.expense.findMany({
      where: { orgId: await getOrgId(), id: { in: ids } },
      select: {
        id: true,
        state: true,
        qbMatchState: true,
        backfill: true,
        needsReimbursement: true,
        approvals: { select: { status: true, notes: true }, orderBy: { id: "asc" } },
        auditLog: { where: { action: "qb_skipped" satisfies ExpenseAuditAction }, select: { valueAfter: true }, orderBy: { id: "desc" }, take: 1 },
        _count: { select: { lineItems: { where: { signoffs: { none: { seat: "SUBMITTER" } } } } } },
      },
    });
    return new Map(expenses.map((e) => [e.id, expenseOutcomeOf({ ...e, skippedAs: e.auditLog[0]?.valueAfter ?? null, unconfirmedLines: e._count.lineItems })]));
  },
};
