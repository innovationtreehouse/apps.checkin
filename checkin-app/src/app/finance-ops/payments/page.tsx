"use client";

import { useState, useEffect, useCallback } from 'react';
import { Stack } from '@mantine/core';
import { clearError, errorMessage, HttpError, showError, showSuccess } from '@checkin/component-ui';
import { api } from '@/lib/api';
import { useCloseIfGone } from '@/hooks/useCloseIfGone';
import { useRequireRole } from '@/hooks/useRequireRole';
import { hasAnyRole } from '@/lib/nav/gates';
import { PAYMENT_PROBLEM_ROLES } from '@/lib/nav/sections/revenueOps';
import { PageLoader } from "@/components/ui/PageLoader";
import { MatchAuditPanel } from "@/components/admin/MatchAuditPanel";
import type { PaymentException, SyncRun, SyncStatus } from './payments';
import { PaymentProblemsTable } from './PaymentProblemsTable';
import { PaymentsSyncHeader } from './PaymentsSyncHeader';
import { ResolveProblemModal } from './ResolveProblemModal';

const DONE_MESSAGES = {
  claim: "Claimed. It stays on this list until it's marked as handled.",
  unclaim: 'Unclaimed. Anyone on the Board can claim it.',
  resolve: 'Marked as handled and removed from this list.',
  dispute_won: 'Dispute recorded as won.',
} as const;

// Mirrors POST /api/finance-ops/payments/reconcile.
type ReconcileRun = { configured: boolean; ordersScanned: number; reversalsRaised: number; failed: number };

// The outcome of one status read. `ok: false` means the read itself failed (the mirror
// is unwired or unreadable); `{ ok: true, run: null }` means it succeeded and the mirror
// simply has no runs. Keeping them apart is the whole point — see fetchSyncRun.
type SyncFetch = { ok: true; run: SyncRun | null } | { ok: false };

// Polling budget after a manual sync: 20 × 6s ≈ 2 minutes. Bounded on purpose —
// every poll queries the mirror and keeps the scale-to-zero Aurora cluster awake,
// which is the cost that makes the automatic sync daily rather than continuous.
// A sync still running at the cap is not lost, just no longer watched;
// the status line picks it up on the next page load.
const POLL_INTERVAL_MS = 6_000;
const POLL_MAX_ATTEMPTS = 20;

// RUNNING is the only non-terminal state. COMPLETED / FAILED / ABANDONED all mean
// "stop watching" — ABANDONED being s-read's reaper relabelling a run whose process
// was killed, which is exactly why polling must not treat "not COMPLETED" as "keep
// waiting". An unrecognised status also stops: s-read owns this enum, and a value we
// do not know is not grounds to poll forever.
const isTerminal = (status: string) => status !== 'RUNNING';

// The chip saying the daily check held the lease; a later check that runs clears it.
const CHECK_HELD_KEY = 'payment-check-held';

// The chip saying the problem rows didn't load; the next load that works clears it.
const LOAD_FAILED_KEY = 'payment-problems-load-failed';

export default function PaymentProblemsPage() {
  const { user, ready, loading: authLoading } = useRequireRole(PAYMENT_PROBLEM_ROLES);
  // Finance reads the problems and syncs Shopify; only the board acts on a problem or runs the match audit.
  const isBoard = hasAnyRole(user, ['isBoardMember']);

  const [rows, setRows] = useState<PaymentException[]>([]);
  const [loading, setLoading] = useState(true);
  // The latest rows load's failure; while set, it shows in place of the table.
  const [loadError, setLoadError] = useState<string | null>(null);
  // The problem the resolve dialog is open for.
  const [pendingResolve, setPendingResolve] = useState<PaymentException | null>(null);
  const [resolving, setResolving] = useState(false);
  const closeResolveIfGone = useCloseIfGone(
    (id) => rows.some((row) => row.id === id),
    (id) => setPendingResolve((open) => (open?.id === id ? null : open)),
  );
  const [disputeWon, setDisputeWon] = useState(false);
  const [note, setNote] = useState("");
  const [syncing, setSyncing] = useState(false);
  // The daily check held the lease after a sync, so this page still owes a check.
  const [checkOwed, setCheckOwed] = useState(false);
  const [checking, setChecking] = useState(false);
  // The problem whose write is in flight; its buttons stay disabled so a second click can't send again.
  const [busyId, setBusyId] = useState<number | null>(null);
  // null = the status can't be read here, so the last-sync line doesn't render.
  const [syncStatus, setSyncStatus] = useState<SyncStatus | null>(null);

  // Read the status, keeping "couldn't read it" distinct from "read it; no runs yet".
  // Collapsing those into a bare null is what let the poll below report a failed read
  // as "still running" — a claim it had no basis for.
  const fetchSyncRun = useCallback((): Promise<SyncFetch> => fetch('/api/finance-ops/s-read/sync')
    .then(async (res): Promise<SyncFetch> => {
      // 503 (mirror not wired here) or 500 (mirror unreadable — e.g. the SELECT grant
      // isn't in place yet). Both mean: no status, and don't pretend otherwise.
      if (!res.ok) return { ok: false };
      const run: SyncRun | null = (await res.json()).run;
      return { ok: true, run };
    })
    .catch((): SyncFetch => {
      // Freshness is decoration on this page; a failed status read must never
      // surface as an error over the queue itself.
      return { ok: false };
    }),
  []);

  const fetchSyncStatus = useCallback(() => fetch('/api/finance-ops/s-read/sync/status')
    .then(async (res) => {
      setSyncStatus(res.ok ? await res.json() : null);
    })
    .catch(() => {
      setSyncStatus(null);
    }),
  []);

  const fetchRows = useCallback(() => fetch('/api/finance-ops/payments')
    .then(async (res) => {
      if (res.ok) {
        setRows(await res.json());
        setLoadError(null);
        clearError(LOAD_FAILED_KEY);
      } else {
        const message = "Failed to load payment problems. You may not have access.";
        setLoadError(message);
        showError(message, { key: LOAD_FAILED_KEY });
      }
    })
    .catch(() => {
      const message = "Network error loading payment problems.";
      setLoadError(message);
      showError(message, { key: LOAD_FAILED_KEY });
    })
    .finally(() => {
      setLoading(false);
    }),
  []);

  useEffect(() => {
    if (ready) {
      fetchRows();
      fetchSyncStatus();
    }
  }, [ready, fetchRows, fetchSyncStatus]);

  const patch = async (id: number, action: keyof typeof DONE_MESSAGES, noteText?: string): Promise<boolean> => {
    setBusyId(id);
    try {
      await api(`/api/finance-ops/payments/${id}`, { method: 'PATCH', body: JSON.stringify({ action, note: noteText }) });
      await fetchRows();
      showSuccess(DONE_MESSAGES[action]);
      return true;
    } catch (e) {
      showError(errorMessage(e));
      if (e instanceof HttpError && e.status === 409) {
        await fetchRows();
        closeResolveIfGone(id);
      }
      return false;
    } finally {
      setBusyId(null);
    }
  };

  // Run the payment check on the freshly synced mirror, then reload the rows it writes.
  // The sync's own success message stays; a check that can't run adds its own chip.
  // A check the daily run blocked stays owed: "Run the payment check" retries it
  // without starting another sync.
  const refreshProblems = async () => {
    setChecking(true);
    try {
      const run = await api<ReconcileRun>('/api/finance-ops/payments/reconcile', { method: 'POST' });
      setCheckOwed(false);
      clearError(CHECK_HELD_KEY);
      if (run.failed > 0) {
        showError(`Shopify data is fresh, but ${run.failed} order(s) couldn't be checked, so the payment problems may be incomplete.`);
      }
    } catch (e) {
      if (e instanceof HttpError && e.status === 409) {
        setCheckOwed(true);
        showError('Shopify data is fresh, but the daily payment check is running now. Press "Run the payment check" in a few minutes to see the payment problems it finds.', { key: CHECK_HELD_KEY });
      } else {
        clearError(CHECK_HELD_KEY);
        showError("Shopify data is fresh, but the payment problems couldn't be refreshed.");
      }
    } finally {
      setChecking(false);
    }
    await fetchRows();
  };

  // Force an s-read incremental sync. The mirror behind "Live payment" refreshes once
  // a day, so a problem fixed in Shopify this morning still reads stale here until
  // tomorrow. The POST only STARTS the sync, so we then poll for the run it started.
  // Once it completes, the payment check re-runs on the fresh mirror and the table
  // reloads; a sync that ends any other way only reloads the table.
  const triggerSync = async () => {
    setSyncing(true);
    try {
      // The run in the mirror before the click. Only a run that started after it is
      // this click's; both timestamps come from s-read, so clock skew between the
      // browser, the app and the reader cannot misplace it. A run still RUNNING at the
      // click holds s-read's lock and the new request is skipped, so that run is the
      // one to follow.
      const before = await fetchSyncRun();
      await api('/api/finance-ops/s-read/sync', { method: 'POST' });
      showSuccess('Shopify sync started…');

      // The read failed — the mirror is unwired or unreadable. The sync itself was
      // started regardless (s-read is off doing it), so say exactly that: we cannot
      // watch it. Reporting "still running" here would be inventing a status, and it
      // would hide the actual fault behind a plausible sentence.
      const statusUnreadable = () => showError("Shopify sync started, but its status can't be read in this environment. Run diagnostics on the System Status page to see why.");
      if (!before.ok) {
        statusUnreadable();
        return;
      }
      const baseline = before.run;
      const alreadyRunning = baseline !== null && !isTerminal(baseline.status);
      const isBaseline = (run: SyncRun) =>
        baseline !== null && Date.parse(run.startedAt) === Date.parse(baseline.startedAt);
      const isFollowed = (run: SyncRun) =>
        !baseline || Date.parse(run.startedAt) > Date.parse(baseline.startedAt) || (alreadyRunning && isBaseline(run));
      let sawFollowedRun = alreadyRunning;

      for (let i = 0; i < POLL_MAX_ATTEMPTS; i++) {
        await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
        const res = await fetchSyncRun();
        if (!res.ok) {
          statusUnreadable();
          return;
        }

        // No followed run yet: s-read stamps a row when it starts, so keep waiting
        // rather than reporting an earlier run's result.
        if (!res.run || !isFollowed(res.run)) continue;
        sawFollowedRun = true;
        if (!isTerminal(res.run.status)) continue;

        const { status } = res.run;
        const subject = isBaseline(res.run) ? 'A sync was already running; it' : 'Shopify sync';
        await fetchSyncStatus();
        if (status === 'COMPLETED') {
          showSuccess(`${subject} finished. Live payment amounts are up to date.`);
          await refreshProblems();
        } else {
          await fetchRows();
          showError(`${subject} ${status.toLowerCase()}. Live payment amounts may still be stale.`);
        }
        return;
      }
      if (!sawFollowedRun) {
        showError("The sync was requested but hasn't started yet. Check back in a few minutes.");
        return;
      }
      // The run is still going and nothing has failed, so this is a success message.
      showSuccess('Shopify sync is still running. Reload the page in a few minutes to see the result.');
    } catch (e) {
      showError(errorMessage(e));
    } finally {
      setSyncing(false);
    }
  };

  const handleResolve = (row: PaymentException, won = false) => {
    setPendingResolve(row);
    setDisputeWon(won);
    setNote("");
  };

  const confirmResolve = async () => {
    if (!pendingResolve) return;
    setResolving(true);
    try {
      if (await patch(pendingResolve.id, disputeWon ? 'dispute_won' : 'resolve', note)) setPendingResolve(null);
    } finally {
      setResolving(false);
    }
  };

  if (authLoading || loading) {
    return <PageLoader />;
  }

  if (!ready) return null;

  return (
    <Stack>
      <PaymentsSyncHeader
        checkOwed={checkOwed}
        checking={checking}
        syncing={syncing}
        syncStatus={syncStatus}
        canResolve={isBoard}
        onRunCheck={refreshProblems}
        onSync={triggerSync}
      />

      <PaymentProblemsTable
        rows={rows}
        error={loadError ? { what: 'the payment problems', message: loadError, onRetry: () => void fetchRows() } : null}
        busyId={busyId}
        actions={isBoard ? { onClaim: (id) => patch(id, 'claim'), onUnclaim: (id) => patch(id, 'unclaim'), onResolve: (row) => handleResolve(row), onDisputeWon: (row) => handleResolve(row, true) } : null}
      />

      {isBoard && (
        <>
          <MatchAuditPanel />

          <ResolveProblemModal
            opened={pendingResolve !== null}
            onClose={() => setPendingResolve(null)}
            saving={resolving}
            problemKind={pendingResolve?.kind}
            disputeWon={disputeWon}
            note={note}
            onNoteChange={setNote}
            onConfirm={confirmResolve}
          />
        </>
      )}
    </Stack>
  );
}
