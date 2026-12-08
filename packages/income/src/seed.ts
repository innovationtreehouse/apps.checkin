import { db } from "./db";
import { RECON_KIND, RECON_STATUS } from "./lib/reconcile";
import { DEPOSIT_SOURCE } from "./lib/sources";

const DAY_MS = 24 * 60 * 60 * 1000;
const day = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY_MS).toISOString().slice(0, 10);

// One Shopify payout per reconciliation state the income screens show. Payouts and deposits come
// from the store mirror and QuickBooks, neither of which a laptop has, so these are written as rows.
const PAYOUTS = [
  { id: "seed-1", daysAgo: 45, netCents: 19400, status: RECON_STATUS.OPEN, kind: RECON_KIND.NO_DEPOSIT },
  { id: "seed-2", daysAgo: 3, netCents: 31250, status: RECON_STATUS.WAITING, kind: null },
  { id: "seed-3", daysAgo: 30, netCents: 52800, status: RECON_STATUS.OPEN, kind: RECON_KIND.TXN_SUM_MISMATCH, depositTotalCents: 52300 },
  { id: "seed-4", daysAgo: 20, netCents: 12000, status: RECON_STATUS.MATCHED, kind: null, depositTotalCents: 12000 },
  { id: "seed-5", daysAgo: 60, netCents: 8650, status: RECON_STATUS.POSTED, kind: null, depositTotalCents: 8650 },
];

/** Dev seed: the payouts above for `orgId` (the host's seeded Org). Idempotent. */
export async function seedIncomeDev(orgId: string): Promise<void> {
  for (const p of PAYOUTS) {
    const payoutGid = `gid://shopify/ShopifyPaymentsPayout/${p.id}`;
    const deposit = p.depositTotalCents === undefined ? {} : { depositId: `DEP-${p.id}`, depositTxnDate: day(p.daysAgo - 1), depositTotalCents: p.depositTotalCents };
    await db.payoutReconciliation.upsert({
      where: { orgId_source_payoutGid: { orgId, source: DEPOSIT_SOURCE.SHOPIFY, payoutGid } },
      create: { orgId, source: DEPOSIT_SOURCE.SHOPIFY, payoutGid, payoutDate: day(p.daysAgo), payoutNetCents: p.netCents, status: p.status, kind: p.kind, ...deposit },
      update: {},
    });
  }
}
