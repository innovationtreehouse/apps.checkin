import { ServiceError, type StuckItem } from "@checkin/component-kit";
import { db } from "./db";
import { getOrgId } from "./runtime";
import { RECON_KIND, RECON_STATUS } from "./lib/reconcile";
import { HELD_PREFIX, reconciliationService } from "./services/reconciliationService";

const QB_POSTING = "QuickBooks posting";
const QB_POSTING_OVER_CAP = "QuickBooks posting over cap";
const STEP_KIND: Record<string, string> = { [QB_POSTING]: RECON_KIND.POST_FAILED, [QB_POSTING_OVER_CAP]: RECON_KIND.OVER_CAP };
const QUEUE_HREF = "/income/reconciliation";
/** What a retry that did not reach the books answers; the reason itself stays in finance's queue. */
const NOT_POSTED = "Retried, and it was not posted; the reconciliation queue shows why";

/**
 * Open payouts whose deposit create failed (POST_FAILED) or that are over the per-run cap (OVER_CAP),
 * timed by their first create attempt, or for one never attempted by when it was last moved.
 */
export async function stuckItems(): Promise<StuckItem[]> {
  const rows = await db.payoutReconciliation.findMany({
    where: { orgId: await getOrgId(), status: RECON_STATUS.OPEN, kind: { in: [RECON_KIND.POST_FAILED, RECON_KIND.OVER_CAP] } },
    select: { id: true, kind: true, qbCreateAttemptedAt: true, updatedAt: true },
  });
  return rows.map((r) => ({
    id: String(r.id),
    step: r.kind === RECON_KIND.OVER_CAP ? QB_POSTING_OVER_CAP : QB_POSTING,
    href: QUEUE_HREF,
    failedAt: r.qbCreateAttemptedAt ?? r.updatedAt,
  }));
}

/**
 * Runs finance's Retry create once for the person `by` who pressed Retry: match before create,
 * outside the per-run caps. Returns only when the payout is booked or matched; any other outcome
 * answers an error that carries no error text. A payout not stuck at that step answers 404.
 */
export async function retryStuckItem({ id, step }: { id: string; step: string }, by: { userId: number; username: string | null }): Promise<void> {
  const orgId = await getOrgId();
  const kind = STEP_KIND[step];
  const stuck = kind && (await db.payoutReconciliation.findFirst({ where: { id: Number(id) || -1, orgId, status: RECON_STATUS.OPEN, kind }, select: { id: true } }));
  if (!stuck) throw new ServiceError(404, `No ${step} stuck for payout ${id} in income`);
  let row;
  try {
    row = await reconciliationService.retry(orgId, stuck.id, { userId: by.userId, username: by.username ?? undefined });
  } catch (err) {
    if (err instanceof ServiceError && err.message.startsWith(HELD_PREFIX)) throw new ServiceError(409, NOT_POSTED);
    throw err;
  }
  if (row.status !== RECON_STATUS.POSTED && row.status !== RECON_STATUS.MATCHED && row.status !== RECON_STATUS.RESOLVED) {
    throw new ServiceError(409, NOT_POSTED);
  }
}
