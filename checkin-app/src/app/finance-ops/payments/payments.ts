import type { PaymentExceptionKind } from '@/generated/prisma/client';
import { shopifyReadErrorText } from '@/lib/problemsLines';
import { relTime } from '@/lib/time';

// Mirrors the flat shape returned by GET /api/finance-ops/payments.
export type PaymentException = {
  id: number;
  kind: PaymentExceptionKind;
  severity: 'WARN' | 'CRITICAL';
  status: 'OPEN' | 'ACKNOWLEDGED' | 'RESOLVED';
  shopifyOrderId: string | null;
  processId: number | null;
  programId: number | null;
  personId: number | null;
  detectedAt: string;
  /** Who is handling a claimed (ACKNOWLEDGED) problem; absent when no claimer is on record. */
  claimedByName?: string | null;
  claimedAt?: string | null;
  familyName: string | null;
  familyEmail: string | null;
  programName: string | null;
  /** Shopify's name for the order, e.g. "#1042". */
  orderName: string | null;
  reason: string | null;
  /** The reason was worked out when the page loaded and rests on the app's state now. */
  reasonAsOfNow: boolean;
  order: OrderPanel | null;
  live: {
    financialStatus: string | null;
    totalCents: number;
    totalRefundedCents: number;
    cancelledAt: string | null;
  } | null;
  /** The viewer may not act on it: it is about them or their household. Null when the order couldn't be read to tell. */
  ownHousehold: boolean | null;
};

/** The order behind a payment problem, as the mirror holds it now. */
export type OrderPanel = {
  customerEmail: string | null;
  processedAt: string | null;
  /** Present checkout attributes; the signature's value is always null. */
  attributes: { key: string; value: string | null }[];
  lines: { title: string | null; quantity: number; currentQuantity: number; variantId: string | null; sellsAs: string | null }[];
  relatedOrders: {
    legacyId: string | null;
    name: string | null;
    processedAt: string | null;
    financialStatus: string | null;
    totalCents: number;
    totalRefundedCents: number;
    cancelledAt: string | null;
    sameEmail: boolean;
    sameVariant: boolean;
  }[];
};

/** What the Board calls each kind of payment problem. */
const KIND_TITLES: Record<PaymentExceptionKind, string> = {
  PAID_WHILE_BLOCKED: 'Paid while blocked',
  NO_ITEM: 'Order has no matching product',
  UNMATCHED_ORDER: 'Order matches nothing',
  REFUND: 'Refunded',
  CHARGEBACK: 'Chargeback',
  CANCELLED: 'Order cancelled',
  REVERSED_BEFORE_ACTIVATION: 'Refunded before activation',
  AMOUNT_MISMATCH: 'Seats or amount do not match',
  ACTIVE_WITHOUT_PAYMENT: 'Active without payment',
  DISCOUNT_UNAUTHORIZED: 'Discount not allowed',
  PAYMENT_UNVERIFIABLE: 'Payment cannot be checked',
  DENIED_HOUSEHOLD_ACTIVITY: 'Activity on a denied household',
  DUPLICATE_PAYMENT: 'Seat paid twice',
  UNCLAIMED_SEATS: 'Unclaimed seats',
  MIXED_HOUSEHOLDS: 'Order spans households',
  DUPLICATE_MEMBERSHIP_PAYMENT: 'Membership paid twice',
  CHECK_FAILED: 'Daily check failed on this order',
  CHECK_STOPPED: 'Daily check stopped',
};

/** The Board's title for a kind; an unknown kind reads as its words. */
export function kindTitle(kind: PaymentExceptionKind): string {
  const words = kind.toLowerCase().replace(/_/g, ' ');
  return KIND_TITLES[kind] ?? words.charAt(0).toUpperCase() + words.slice(1);
}

/** The order's page in Shopify admin, or null without a store domain. */
export function shopifyOrderUrl(storeDomain: string | null, legacyId: string | null): string | null {
  return storeDomain && legacyId ? `https://${storeDomain}/admin/orders/${legacyId}` : null;
}

// Mirrors GET /api/finance-ops/s-read/sync. `status` is s-read's enum, read verbatim
// — treat anything outside the known set as "no longer running" (see isTerminal in page.tsx).
export type SyncRun = {
  status: string;
  kind: string;
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
};

// Mirrors GET /api/finance-ops/s-read/sync/status.
export type SyncStatus = { scheduled: SyncRun | null; running: SyncRun | null; laterRepair: SyncRun | null };

/** "12 min ago (completed)". */
function describeRun(run: SyncRun): string {
  return `${relTime(run.finishedAt ?? run.startedAt)} (${run.status.toLowerCase()})`;
}

/**
 * A running daily read's line, the last finished daily read's line, s-read's error
 * when that read failed or was cut off, then a repair's line when one finished after it.
 */
export function describeSyncStatus({ scheduled, running, laterRepair }: SyncStatus): string[] {
  const lines = running ? [`Daily Shopify read running, started ${relTime(running.startedAt)}.`] : [];
  lines.push(`Last daily Shopify read: ${scheduled ? describeRun(scheduled) : 'never'}.`);
  if (scheduled?.error && (scheduled.status === 'FAILED' || scheduled.status === 'ABANDONED')) {
    lines.push(`It stopped with: ${shopifyReadErrorText(scheduled.error)}`);
  }
  if (laterRepair) {
    const who = laterRepair.kind === 'BACKFILL' ? 'Backfilled' : 'Repaired by a sysadmin';
    lines.push(`${who} ${describeRun(laterRepair)}.`);
  }
  return lines;
}
