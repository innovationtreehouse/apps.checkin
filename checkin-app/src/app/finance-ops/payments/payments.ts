import { relTime } from '@/lib/time';

// Mirrors the flat shape returned by GET /api/finance-ops/payments.
export type PaymentException = {
  id: number;
  kind: string;
  severity: 'WARN' | 'CRITICAL';
  status: 'OPEN' | 'ACKNOWLEDGED' | 'RESOLVED';
  shopifyOrderId: string | null;
  processId: number | null;
  programId: number | null;
  personId: number | null;
  detectedAt: string;
  familyName: string | null;
  familyEmail: string | null;
  programName: string | null;
  detail: string | null;
  live: {
    financialStatus: string | null;
    totalCents: number;
    totalRefundedCents: number;
    cancelledAt: string | null;
  } | null;
};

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
    lines.push(`It stopped with: ${scheduled.error}`);
  }
  if (laterRepair) {
    const who = laterRepair.kind === 'BACKFILL' ? 'Backfilled' : 'Repaired by a sysadmin';
    lines.push(`${who} ${describeRun(laterRepair)}.`);
  }
  return lines;
}
