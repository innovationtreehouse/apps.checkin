/**
 * The reaper's staleness threshold: which RUNNING rows it relabels ABANDONED.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { PrismaClient } from "../../src/db/client.js";
import { SyncKind, SyncStatus } from "../../src/generated/prisma/client.js";
import { reapStaleRuns } from "../../src/sync/run.js";

const STORE = "reaper-test.myshopify.com";

type Reapable = { storeId: string; kind: SyncKind; startedAt: Date; status: SyncStatus };

/** A RUNNING row in the reaper's own filter, judged the way Postgres would. */
const matchesReaper = (where: { status: SyncStatus; startedAt: { lt: Date } }, run: Reapable) =>
  run.status === where.status && run.startedAt < where.startedAt.lt;

const MINUTE = 60 * 1000;
const NOW = new Date("2026-11-23T12:00:00Z");
const runningSince = (minutes: number): Reapable => ({
  storeId: STORE,
  kind: SyncKind.INCREMENTAL,
  startedAt: new Date(NOW.getTime() - minutes * MINUTE),
  status: SyncStatus.RUNNING,
});

/** The rows a reap would relabel, from the filter it hands the database. */
async function reapedOf(runs: Reapable[]): Promise<Reapable[]> {
  const updateMany = vi.fn<(args: { where: { status: SyncStatus; startedAt: { lt: Date } } }) => Promise<{ count: number }>>(
    async () => ({ count: 0 }),
  );
  await reapStaleRuns({ syncRun: { updateMany } } as unknown as PrismaClient);
  const { where } = updateMany.mock.calls[0][0];
  return runs.filter((run) => matchesReaper(where, run));
}

describe("the staleness threshold", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
    delete process.env.SYNC_DEADLINE_MINUTES;
  });

  it("leaves a run 20 minutes in, still inside the 55-minute deadline", async () => {
    expect(await reapedOf([runningSince(20)])).toEqual([]);
  });

  it("leaves a run just past the deadline until the margin has passed too", async () => {
    expect(await reapedOf([runningSince(56)])).toEqual([]);
  });

  it("abandons a run past the deadline and its margin", async () => {
    const dead = runningSince(61);
    expect(await reapedOf([dead, runningSince(20)])).toEqual([dead]);
  });

  it("follows SYNC_DEADLINE_MINUTES, so a longer deadline is never reaped early", async () => {
    process.env.SYNC_DEADLINE_MINUTES = "120";
    const longRun = runningSince(90);
    const dead = runningSince(126);
    expect(await reapedOf([longRun, dead])).toEqual([dead]);
  });
});
