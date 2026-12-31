// The reimbursements in submitter review that wait for the person reimbursed to confirm them, and
// what started each wait. Once the expense exists, expense keeps the wait and its own emails.
import type { Prisma } from "../generated/prisma/client";
import type { Db, Tx } from "../db";
import type { ReceiptAuditAction } from "./auditActions";
import { withLivePeople } from "./livePeople";

/** A reimbursement in submitter review: the emails, the menu count and the confirm page all read it. */
export const REIMBURSEMENT_IN_REVIEW = { needsReimbursement: true, details: { stage: "submitter_review" } } as const satisfies Prisma.ReceiptWhereInput;

/** The audit rows that start a wait: the receipt entering submitter review, or a new person being reimbursed. */
const STARTS_WAIT: Prisma.ReceiptAuditLogWhereInput = {
  OR: [
    { action: "pipeline_transition" satisfies ReceiptAuditAction, valueAfter: { startsWith: "submitter_review" } },
    { action: "reimbursement_updated" satisfies ReceiptAuditAction, fieldChanged: "reimburseePersonId" },
  ],
};

export interface ConfirmationWait {
  receiptId: string;
  /** The live person who confirms. */
  personId: number;
  /** They uploaded it too, so they confirm on the receipt's own page. */
  ownUpload: boolean;
  /** Names this wait: the audit row that started it, or 0 when none did. A new wait has a new one. */
  key: number;
  since: Date;
}

/** Every wait in submitter review, or the one receipt's, longest first. */
export async function confirmationWaits(client: Db | Tx, orgId: string, receiptId?: string): Promise<ConfirmationWait[]> {
  const rows = await withLivePeople(
    await client.receipt.findMany({
      where: { orgId, ...REIMBURSEMENT_IN_REVIEW, reimburseePersonId: { not: null }, ...(receiptId && { id: receiptId }) },
      select: {
        id: true,
        uploadedByUserId: true,
        reimburseePersonId: true,
        uploadedAt: true,
        auditLogs: { where: STARTS_WAIT, orderBy: { id: "desc" }, take: 1, select: { id: true, changedAt: true } },
      },
    }),
  );
  return rows
    .flatMap(({ id, uploadedByUserId, reimburseePersonId, uploadedAt, auditLogs: [start] }) =>
      reimburseePersonId === null
        ? []
        : [{ receiptId: id, personId: reimburseePersonId, ownUpload: reimburseePersonId === uploadedByUserId, key: start?.id ?? 0, since: start?.changedAt ?? uploadedAt }],
    )
    .sort((a, b) => a.since.getTime() - b.since.getTime());
}
