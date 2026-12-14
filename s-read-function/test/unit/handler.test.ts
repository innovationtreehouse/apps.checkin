/**
 * The Lambda entry point (handler): event routing, the reap-then-resolve-store
 * startup order, and — the important branch — that a ConcurrentRunError is swallowed
 * into a clean `{ skipped: true }` while any other error propagates. All collaborators
 * are mocked so this isolates the handler's own control flow.
 */
import { it, expect, vi, beforeEach } from "vitest";

// Hoisted so the class exists when the (hoisted) vi.mock factory below references it.
const { ConcurrentRunError } = vi.hoisted(() => ({
  ConcurrentRunError: class ConcurrentRunError extends Error {
    constructor() {
      super("advisory lock already held");
      this.name = "ConcurrentRunError";
    }
  },
}));

vi.mock("@checkin/s-ingest-core", () => ({
  prisma: { __fake: true },
  loadDbConfig: vi.fn(() => ({ storeId: "configured-store" })),
  loadFiscalYearEndMonth: vi.fn(() => 9),
  loadShopifyConfig: vi.fn(() => ({ endpoint: "https://x/graphql.json", adminToken: "t", cutoverDate: "2026-01-01" })),
  reapStaleRuns: vi.fn(),
  runRetention: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  ConcurrentRunError,
}));

vi.mock("../../src/shopify/client.js", () => ({ createShopifyClient: vi.fn(() => ({ request: vi.fn(), endpoint: "e" })) }));
vi.mock("../../src/sync/store.js", () => ({ ensureStore: vi.fn() }));
vi.mock("../../src/sync/incremental.js", () => ({ runIncremental: vi.fn() }));
vi.mock("../../src/sync/backfill.js", () => ({ runBackfill: vi.fn() }));
vi.mock("../../src/monitoring.js", () => ({ buildHeartbeatSink: vi.fn(() => undefined) }));

import { handler } from "../../src/handler.js";
import { prisma, reapStaleRuns, runRetention, loadDbConfig } from "@checkin/s-ingest-core";
import { buildHeartbeatSink } from "../../src/monitoring.js";
import { ensureStore } from "../../src/sync/store.js";
import { runIncremental } from "../../src/sync/incremental.js";
import { runBackfill } from "../../src/sync/backfill.js";

const order: string[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  order.length = 0;
  vi.mocked(reapStaleRuns).mockImplementation(async () => {
    order.push("reap");
    return 0;
  });
  vi.mocked(ensureStore).mockImplementation(async () => {
    order.push("ensureStore");
    return { storeId: "live-store", shopGid: "gid://shopify/Shop/1", numericId: "1", name: "Shop" };
  });
  vi.mocked(runIncremental).mockResolvedValue({ orders: 1, payouts: 0, balanceTransactions: 0 });
  vi.mocked(runRetention).mockResolvedValue({ rawEvents: 2, exports: 1, failed: 0 });
  vi.mocked(runBackfill).mockResolvedValue({ ordersBulk: { action: "NONE" }, payouts: 0, balanceTransactions: 0 });
});

it("defaults to an incremental run and returns its result with the retention pass's", async () => {
  const res = await handler({});
  expect(res).toEqual({ orders: 1, payouts: 0, balanceTransactions: 0, retention: { rawEvents: 2, exports: 1, failed: 0 } });
  expect(runIncremental).toHaveBeenCalledTimes(1);
  expect(runBackfill).not.toHaveBeenCalled();
});

it("routes mode=backfill to runBackfill", async () => {
  await handler({ mode: "backfill" });
  expect(runBackfill).toHaveBeenCalledTimes(1);
  expect(runIncremental).not.toHaveBeenCalled();
  expect(runRetention).not.toHaveBeenCalled();
});

it("runs retention on the live store after the incremental sync, with the configured fiscal year end", async () => {
  vi.mocked(runIncremental).mockImplementation(async () => {
    order.push("incremental");
    return { orders: 0, payouts: 0, balanceTransactions: 0 };
  });
  vi.mocked(runRetention).mockImplementation(async () => {
    order.push("retention");
    return { rawEvents: 0, exports: 0, failed: 0 };
  });
  await handler({});
  expect(order).toEqual(["reap", "ensureStore", "incremental", "retention"]);
  expect(vi.mocked(runRetention).mock.calls[0]).toEqual([prisma, "live-store", 9]);
});

it("keeps the sync's result when retention loses the run lock", async () => {
  vi.mocked(runRetention).mockRejectedValue(new ConcurrentRunError());
  const res = await handler({});
  expect(res).toEqual({ orders: 1, payouts: 0, balanceTransactions: 0, retention: { skipped: true } });
});

it("rethrows a retention failure other than the run lock", async () => {
  vi.mocked(runRetention).mockRejectedValue(new Error("db down"));
  await expect(handler({})).rejects.toThrow("db down");
});

it("reaps stale runs before resolving the store, and uses the configured store id as the seed", async () => {
  await handler({});
  expect(order).toEqual(["reap", "ensureStore"]);
  expect(vi.mocked(ensureStore).mock.calls[0][2]).toBe("configured-store");
  expect(loadDbConfig).toHaveBeenCalled();
});

it("hands the reaper the heartbeat sink, so the watchdog hears about killed runs", async () => {
  const sink = vi.fn();
  vi.mocked(buildHeartbeatSink).mockReturnValueOnce(sink);
  await handler({});
  expect(reapStaleRuns).toHaveBeenCalledWith(prisma, sink);
});

it("runs on the live store id, not the configured one", async () => {
  await handler({});
  // runIncremental(prisma, client, storeId, cfg, heartbeat) — storeId is the resolved live value
  expect(vi.mocked(runIncremental).mock.calls[0][2]).toBe("live-store");
});

it("swallows ConcurrentRunError into a benign skip result", async () => {
  vi.mocked(runIncremental).mockRejectedValue(new ConcurrentRunError());
  const res = await handler({});
  expect(res).toMatchObject({ skipped: true, mode: "incremental" });
  expect(res.reason).toMatch(/already in progress/);
});

it("rethrows any other error", async () => {
  vi.mocked(runIncremental).mockRejectedValue(new Error("boom"));
  await expect(handler({})).rejects.toThrow("boom");
});

it("stops before any run when the store is unreachable", async () => {
  vi.mocked(ensureStore).mockRejectedValue(new Error("store unreachable"));
  await expect(handler({})).rejects.toThrow("store unreachable");
  expect(runIncremental).not.toHaveBeenCalled();
  expect(runBackfill).not.toHaveBeenCalled();
  expect(runRetention).not.toHaveBeenCalled();
});

it("stops before resolving the store or starting a run when the reaper fails", async () => {
  vi.mocked(reapStaleRuns).mockRejectedValue(new Error("database unreachable"));
  await expect(handler({})).rejects.toThrow("database unreachable");
  expect(ensureStore).not.toHaveBeenCalled();
  expect(runIncremental).not.toHaveBeenCalled();
  expect(runBackfill).not.toHaveBeenCalled();
  expect(runRetention).not.toHaveBeenCalled();
});

it("rejects an unknown mode at the Zod boundary", async () => {
  await expect(handler({ mode: "sideways" })).rejects.toThrow();
  expect(reapStaleRuns).not.toHaveBeenCalled(); // failed before doing any work
});
