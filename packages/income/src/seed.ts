import { db } from "./db";
import { RECON_KIND, RECON_ORIGIN, RECON_RESOLUTION, RECON_STATUS } from "./lib/reconcile";
import { DEPOSIT_SOURCE } from "./lib/sources";

const DAY_MS = 24 * 60 * 60 * 1000;
const day = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY_MS).toISOString().slice(0, 10);

type SeedDeposit = { totalCents: number; origin: string; resolution: string; reason?: string };
type SeedPayout = { id: string; daysAgo: number; netCents: number; status: string; kind: string | null; deposit?: SeedDeposit };

// One Shopify payout per reconciliation state the income screens show, each shaped as reconcile or
// finance would leave it. Payouts and deposits come from the store mirror and QuickBooks, neither of
// which a laptop has, so these are written as rows.
const PAYOUTS: SeedPayout[] = [
  { id: "seed-1", daysAgo: 45, netCents: 19400, status: RECON_STATUS.OPEN, kind: RECON_KIND.NO_DEPOSIT },
  { id: "seed-2", daysAgo: 3, netCents: 31250, status: RECON_STATUS.WAITING, kind: null },
  { id: "seed-3", daysAgo: 30, netCents: 52800, status: RECON_STATUS.OPEN, kind: RECON_KIND.TXN_SUM_MISMATCH },
  {
    id: "seed-4", daysAgo: 20, netCents: 12000, status: RECON_STATUS.MATCHED, kind: null,
    deposit: { totalCents: 12000, origin: RECON_ORIGIN.MATCHED, resolution: RECON_RESOLUTION.AUTO },
  },
  {
    id: "seed-5", daysAgo: 60, netCents: 8650, status: RECON_STATUS.POSTED, kind: null,
    deposit: { totalCents: 8650, origin: RECON_ORIGIN.CREATED, resolution: RECON_RESOLUTION.AUTO },
  },
  {
    id: "seed-6", daysAgo: 40, netCents: 27500, status: RECON_STATUS.RESOLVED, kind: null,
    deposit: { totalCents: 27000, origin: RECON_ORIGIN.MATCHED, resolution: RECON_RESOLUTION.MANUAL, reason: "Processor fee taken from the deposit" },
  },
];

/**
 * Dev seed: the payouts above for `orgId` (the host's seeded Org). Idempotent. The WAITING payout
 * makes deposit exclusions read QuickBooks, so only a caller with QuickBooks asks for it.
 */
export async function seedIncomeDev(orgId: string, { includeWaiting = false }: { includeWaiting?: boolean } = {}): Promise<void> {
  for (const p of PAYOUTS) {
    if (p.status === RECON_STATUS.WAITING && !includeWaiting) continue;
    const payoutGid = `gid://shopify/ShopifyPaymentsPayout/${p.id}`;
    const deposit = p.deposit && {
      depositId: `DEP-${p.id}`,
      depositTxnDate: day(p.daysAgo - 1),
      depositTotalCents: p.deposit.totalCents,
      origin: p.deposit.origin,
      resolution: p.deposit.resolution,
      reason: p.deposit.reason,
      resolvedAt: p.deposit.resolution === RECON_RESOLUTION.MANUAL ? new Date() : undefined,
    };
    await db.payoutReconciliation.upsert({
      where: { orgId_source_payoutGid: { orgId, source: DEPOSIT_SOURCE.SHOPIFY, payoutGid } },
      create: { orgId, source: DEPOSIT_SOURCE.SHOPIFY, payoutGid, payoutDate: day(p.daysAgo), payoutNetCents: p.netCents, status: p.status, kind: p.kind, ...deposit },
      update: {},
    });
  }
}
