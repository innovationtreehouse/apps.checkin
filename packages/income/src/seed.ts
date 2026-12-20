import { randomInt } from "node:crypto";
import { db } from "./db";
import { RECON_KIND, RECON_ORIGIN, RECON_RESOLUTION } from "./lib/reconcile";
import { PayoutReconciliationStatus } from "./generated/prisma/enums";
import { DEPOSIT_SOURCE } from "./lib/sources";

const DAY_MS = 24 * 60 * 60 * 1000;
const day = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY_MS).toISOString().slice(0, 10);

type SeedDeposit = { totalCents: number; origin: string; resolution: string; reason?: string };
type SeedPayout = { id: string; daysAgo: number; netCents: number; status: PayoutReconciliationStatus; kind: string | null; deposit?: SeedDeposit };

// One Shopify payout per reconciliation state the income screens show, each shaped as reconcile or
// finance would leave it. Payouts and deposits come from the store mirror and QuickBooks, neither of
// which a laptop has, so these are written as rows. Each id is a stem; the seeded gid adds a run suffix.
const PAYOUTS: SeedPayout[] = [
  { id: "s1", daysAgo: 45, netCents: 19400, status: PayoutReconciliationStatus.OPEN, kind: RECON_KIND.NO_DEPOSIT },
  { id: "s2", daysAgo: 3, netCents: 31250, status: PayoutReconciliationStatus.WAITING, kind: null },
  { id: "s3", daysAgo: 30, netCents: 52800, status: PayoutReconciliationStatus.OPEN, kind: RECON_KIND.TXN_SUM_MISMATCH },
  {
    id: "s4", daysAgo: 20, netCents: 12000, status: PayoutReconciliationStatus.MATCHED, kind: null,
    deposit: { totalCents: 12000, origin: RECON_ORIGIN.MATCHED, resolution: RECON_RESOLUTION.AUTO },
  },
  {
    id: "s5", daysAgo: 60, netCents: 8650, status: PayoutReconciliationStatus.POSTED, kind: null,
    deposit: { totalCents: 8650, origin: RECON_ORIGIN.CREATED, resolution: RECON_RESOLUTION.AUTO },
  },
  {
    id: "s6", daysAgo: 40, netCents: 27500, status: PayoutReconciliationStatus.RESOLVED, kind: null,
    deposit: { totalCents: 27000, origin: RECON_ORIGIN.MATCHED, resolution: RECON_RESOLUTION.MANUAL, reason: "Processor fee taken from the deposit" },
  },
];

const GID_PREFIX = "gid://shopify/ShopifyPaymentsPayout/";
const FIRST = `${GID_PREFIX}${PAYOUTS[0].id}-`;

/**
 * A seeded payout's gid: its stem plus a suffix fresh after each reset, because the gid is its QuickBooks key
 * and the sandbox keeps the entries an earlier reset's payouts posted. Short enough that the key stays plain.
 */
const seedPayoutGid = (stem: string, run: string) => `${GID_PREFIX}${stem}-${run}`;

/** The suffix the org's seeded payouts already carry, else a new one. */
async function runSuffix(orgId: string): Promise<string> {
  const seeded = await db.payoutReconciliation.findFirst({
    where: { orgId, source: DEPOSIT_SOURCE.SHOPIFY, payoutGid: { startsWith: FIRST } },
    select: { payoutGid: true },
  });
  return seeded?.payoutGid.slice(FIRST.length) ?? randomInt(36 ** 4).toString(36).padStart(4, "0");
}

/**
 * Dev seed: the payouts above for `orgId` (the host's seeded Org). Idempotent. The WAITING payout
 * makes deposit exclusions read QuickBooks, so only a caller with QuickBooks asks for it.
 */
export async function seedIncomeDev(orgId: string, { includeWaiting = false }: { includeWaiting?: boolean } = {}): Promise<void> {
  const run = await runSuffix(orgId);
  for (const p of PAYOUTS) {
    if (p.status === PayoutReconciliationStatus.WAITING && !includeWaiting) continue;
    const payoutGid = seedPayoutGid(p.id, run);
    const deposit = p.deposit && {
      depositId: `DEP-${p.id}-${run}`,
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
