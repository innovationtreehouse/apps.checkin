import { ServiceError, type StuckItem } from "@checkin/component-kit";
import { db } from "./db";
import { getOrgId } from "./runtime";
import { RECON_KIND } from "./lib/reconcile";
import { PayoutReconciliationStatus } from "./generated/prisma/enums";
import { reconciliationService } from "./services/reconciliationService";

const QB_POSTING = "QuickBooks posting";
const QB_POSTING_OVER_CAP = "QuickBooks posting over cap";
const STEP_KIND: Record<string, string> = { [QB_POSTING]: RECON_KIND.POST_FAILED, [QB_POSTING_OVER_CAP]: RECON_KIND.OVER_CAP };
const QUEUE_HREF = "/income/reconciliation";
/** What a retry that did not reach the books answers. */
const NOT_POSTED = "Retried, and it was not posted; the reconciliation queue shows why";

/**
 * Open payouts whose deposit create failed (POST_FAILED) or that are over the per-run cap (OVER_CAP),
 * timed by the row's last write, so a payout that fails again after a dismissal is listed again.
 */
export async function stuckItems(): Promise<StuckItem[]> {
  const rows = await db.payoutReconciliation.findMany({
    where: { orgId: await getOrgId(), status: PayoutReconciliationStatus.OPEN, kind: { in: [RECON_KIND.POST_FAILED, RECON_KIND.OVER_CAP] } },
    select: { id: true, kind: true, updatedAt: true },
  });
  return rows.map((r) => ({
    id: String(r.id),
    step: r.kind === RECON_KIND.OVER_CAP ? QB_POSTING_OVER_CAP : QB_POSTING,
    href: QUEUE_HREF,
    failedAt: r.updatedAt,
  }));
}

/**
 * Runs finance's Retry create once for the person `by` who pressed Retry: match before create,
 * outside the per-run caps. Returns only when the payout is booked or matched; any other outcome
 * throws. A payout not stuck at that step answers 404.
 */
export async function retryStuckItem({ id, step }: { id: string; step: string }, by: { userId: number; username: string | null }): Promise<void> {
  const orgId = await getOrgId();
  const kind = STEP_KIND[step];
  const stuck = kind && (await db.payoutReconciliation.findFirst({ where: { id: Number(id) || -1, orgId, status: PayoutReconciliationStatus.OPEN, kind }, select: { id: true } }));
  if (!stuck) throw new ServiceError(404, `No ${step} stuck for payout ${id} in income`);
  const row = await reconciliationService.retry(orgId, stuck.id, { userId: by.userId, username: by.username ?? undefined });
  if (row.status !== PayoutReconciliationStatus.POSTED && row.status !== PayoutReconciliationStatus.MATCHED && row.status !== PayoutReconciliationStatus.RESOLVED) {
    throw new ServiceError(409, NOT_POSTED);
  }
}
