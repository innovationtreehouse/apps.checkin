/**
 * Wrap an orchestrated run in a `sync_run` record for observability: one row that
 * captures start/finish, status, counts, and any error.
 */
import type { PrismaClient } from "../db/client.js";
import { SyncKind, SyncStatus } from "../generated/prisma/client.js";
import type { Prisma } from "../generated/prisma/client.js";
import { logger } from "@checkin/telemetry";
import { redactSecrets } from "@checkin/utils";
import { withAdvisoryLock } from "./locks.js";
import { staleRunMs } from "./deadline.js";

/**
 * Relabel `sync_run` rows stuck in RUNNING past the run deadline plus a margin to ABANDONED.
 * These are runs whose process died (Lambda timeout/OOM/kill) before writing a terminal
 * status. It touches no watermark or data; the next scheduled run already self-heals via
 * the watermark. Run at handler startup so a dead run never masquerades as in-flight.
 */
export async function reapStaleRuns(prisma: PrismaClient, staleMs: number = staleRunMs()): Promise<number> {
  const cutoff = new Date(Date.now() - staleMs);
  const error = "reaped: still RUNNING past the run deadline (process likely timed out or was killed)";
  const { count } = await prisma.syncRun.updateMany({
    where: { status: SyncStatus.RUNNING, startedAt: { lt: cutoff } },
    data: { status: SyncStatus.ABANDONED, finishedAt: new Date(), error },
  });
  if (count > 0) logger.warn("reaped stale sync runs", { count, staleMs });
  return count;
}

/** Audit attribution for a run. Required in practice for operator ADMIN runs. */
export interface RunMeta {
  /** Who triggered the run (e.g. an IAM principal, an operator id, or "cli:<user>"). */
  actor?: string;
  /** Free-text justification — why the run was triggered. */
  reason?: string;
}

/**
 * A run's `fn` may attach partial progress to the error it throws so that a FAILED run still
 * records how far it got (e.g. a replay that commits row-by-row and dies mid-stream). Throw
 * `Object.assign(err, { partialCounts: {...} })`; withSyncRun writes `partialCounts` into the
 * FAILED row's `counts`. Optional — an error without it just records no counts.
 */
export interface PartialProgressError extends Error {
  partialCounts: Record<string, unknown>;
}

/** Extract a `partialCounts` bag from a thrown error, if the fn attached one. */
function partialCountsOf(err: unknown): Record<string, unknown> | null {
  if (err && typeof err === "object" && "partialCounts" in err) {
    const pc = (err as { partialCounts?: unknown }).partialCounts;
    if (pc && typeof pc === "object") return pc as Record<string, unknown>;
  }
  return null;
}

export async function withSyncRun<T extends Record<string, unknown>>(
  prisma: PrismaClient,
  storeId: string,
  kind: SyncKind,
  objectScope: string,
  fn: (runId: bigint) => Promise<T>,
  meta: RunMeta = {},
): Promise<T> {
  // Serialize every run for a store behind a Postgres advisory lock so raw-log dedup,
  // watermark advance, and the bulk state machine can never interleave across two
  // invocations — correctness does not rest solely on reserved-concurrency = 1. A run that
  // can't take the lock throws ConcurrentRunError *before* any sync_run row is created, so a
  // skipped invocation leaves no FAILED row; the caller treats it as a benign skip.
  return withAdvisoryLock(`sync_run:${storeId}`, async () => {
    const run = await prisma.syncRun.create({
      data: {
        storeId,
        kind,
        objectScope,
        status: SyncStatus.RUNNING,
        actor: meta.actor ?? null,
        reason: meta.reason ?? null,
      },
      select: { id: true },
    });
    try {
      const counts = await fn(run.id);
      const finishedAt = new Date();
      await prisma.syncRun.update({
        where: { id: run.id },
        data: { status: SyncStatus.COMPLETED, finishedAt, counts: counts as Prisma.InputJsonValue },
      });
      logger.info("sync run completed", {
        runId: run.id.toString(),
        kind,
        objectScope,
        actor: meta.actor ?? null,
        reason: meta.reason ?? null,
        ...counts,
      });
      return counts;
    } catch (err) {
      const finishedAt = new Date();
      const message = redactSecrets(err instanceof Error ? err.message : String(err));
      // If fn committed partial work before failing (e.g. a row-by-row replay), persist how far
      // it got so the FAILED run is honest about progress rather than reporting nothing.
      const partialCounts = partialCountsOf(err);
      await prisma.syncRun.update({
        where: { id: run.id },
        data: {
          status: SyncStatus.FAILED,
          finishedAt,
          error: message,
          ...(partialCounts ? { counts: partialCounts as Prisma.InputJsonValue } : {}),
        },
      });
      logger.error("sync run failed", { runId: run.id.toString(), kind, objectScope, partialCounts, err });
      throw err;
    }
  });
}
