import type { DbClient } from "@/lib/db-client";
import type { HouseholdRecipient as ScholarshipRecipient } from "@/lib/emailRecipients";
import { enqueueToEach, enqueueToList } from "@/lib/emailOutbox";
import type { TemplateCtx, TemplateKey } from "@/lib/email-templates/registry";

/**
 * Scholarship / payment-plan emails. Each is written to the email outbox through the request's
 * transaction client and sent after commit with `deliverOutbox`; a failed send is a stuck item on
 * the Problems list.
 *
 * An applicant receives exactly ONE automatic email: the request
 * acknowledgement (`enqueueScholarshipAck`, ungated). Board decisions (program
 * approve/deny, membership approve) are communicated manually by the
 * Scholarship Review Team, not by an automated status email — see
 * docs/architecture/PROGRAM_CAPACITY_AND_SCHOLARSHIPS.md §5.
 */

export type { HouseholdRecipient as ScholarshipRecipient } from "@/lib/emailRecipients";
export { resolveHouseholdRecipients as resolveScholarshipRecipients } from "@/lib/emailRecipients";

/** Writes a request's announcement to the Scholarship Review Team, which is the finance list. */
export async function enqueueReviewTeam<K extends TemplateKey>(db: DbClient, key: K, ctx: TemplateCtx<K>): Promise<number[]> {
    return [await enqueueToList(db, "finance", key, ctx)];
}

/** Writes the ACK, transactional and UNGATED, to every resolved recipient; `whom` names them on the Problems list. */
export function enqueueScholarshipAck<K extends TemplateKey>(db: DbClient, recipients: ScholarshipRecipient[], key: K, ctx: TemplateCtx<K>, whom: string): Promise<number[]> {
    return enqueueToEach(db, recipients.map((r) => r.email), key, ctx, whom);
}
