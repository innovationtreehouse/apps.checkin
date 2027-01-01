// The reimbursements whose expense waits for the person reimbursed to sign the submitter seat, and
// what started each wait.
import type { Prisma } from "../generated/prisma/client";
import type { Db } from "../db";
import type { ExpenseAuditAction } from "./audit";
import { withLiveParties } from "./livePeople";
import { CLOSED_STATES } from "./signoff";

/** The expense audit action naming the fields of a finance change that cleared the submitter's confirmation. */
export const SUBMITTER_CONFIRMATION_VOIDED = "submitter_confirmation_voided" satisfies ExpenseAuditAction;

/** An open reimbursement that takes sign-off: the only kind with a submitter seat. */
export const TAKES_SUBMITTER_SEAT = { needsReimbursement: true, backfill: false, state: { notIn: [...CLOSED_STATES] } } satisfies Prisma.ExpenseWhereInput;

/** One that still lacks the seat on a line: the emails, the menu count and the confirm page all read it. */
export const AWAITS_SUBMITTER_SEAT = { ...TAKES_SUBMITTER_SEAT, lineItems: { some: { signoffs: { none: { seat: "SUBMITTER" } } } } } satisfies Prisma.ExpenseWhereInput;

/** The audit actions that start a wait: a person being named, or a finance change clearing the confirmation. */
const STARTS_WAIT = [SUBMITTER_CONFIRMATION_VOIDED, "reimbursee_set"] satisfies ExpenseAuditAction[];

export interface ConfirmationWait {
  expenseId: string;
  /** The live person who confirms. */
  personId: number;
  /** Names this wait: the audit row that started it, or 0 for the expense's own arrival. A new wait has a new one. */
  key: number;
  since: Date;
}

/** Every wait in the org, or the one expense's, longest first. */
export async function confirmationWaits(client: Db, orgId: string, expenseId?: string): Promise<ConfirmationWait[]> {
  const rows = await withLiveParties(
    await client.expense.findMany({
      where: { orgId, ...AWAITS_SUBMITTER_SEAT, reimburseePersonId: { not: null }, ...(expenseId && { id: expenseId }) },
      select: {
        id: true,
        reimburseePersonId: true,
        submittedAt: true,
        auditLog: { where: { action: { in: [...STARTS_WAIT] } }, orderBy: { id: "desc" }, take: 1, select: { id: true, changedAt: true } },
      },
    }),
  );
  return rows
    .flatMap(({ id, reimburseePersonId, submittedAt, auditLog: [start] }) =>
      reimburseePersonId === null ? [] : [{ expenseId: id, personId: reimburseePersonId, key: start?.id ?? 0, since: start?.changedAt ?? submittedAt }],
    )
    .sort((a, b) => a.since.getTime() - b.since.getTime());
}
