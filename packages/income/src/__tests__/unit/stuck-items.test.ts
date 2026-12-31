/** The Problems list's income ports: payouts whose deposit create failed or is over the cap, with no error text, and their Board retry. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ServiceError } from "@checkin/component-kit";

const ATTEMPTED = new Date("2026-11-02T10:00:00Z");
const FIRST = new Date("2026-11-01T10:00:00Z");
const MOVED = new Date("2026-11-03T10:00:00Z");
const state = vi.hoisted(() => ({
  stuck: true,
  where: [] as unknown[],
  retried: [] as unknown[][],
  result: { status: "POSTED" } as { status: string } | Error,
}));

vi.mock("../../db", () => ({
  db: {
    payoutReconciliation: {
      findMany: async (args: { where: unknown }) => {
        state.where.push(args.where);
        return [
          { id: 7, kind: "POST_FAILED", qbCreateAttemptedAt: ATTEMPTED, qbFirstFailedAt: FIRST, updatedAt: MOVED, reason: "QuickBooks refused: code 6000", qbFaultText: "secret fault" },
          { id: 8, kind: "OVER_CAP", qbCreateAttemptedAt: null, qbFirstFailedAt: null, updatedAt: MOVED },
        ];
      },
      findFirst: async (args: { where: unknown }) => {
        state.where.push(args.where);
        return state.stuck ? { id: 7 } : null;
      },
    },
  },
}));
vi.mock("../../runtime", () => ({ getOrgId: async () => "org-1" }));
vi.mock("../../services/reconciliationService", () => ({
  reconciliationService: {
    retry: async (...args: unknown[]) => {
      state.retried.push(args);
      if (state.result instanceof Error) throw state.result;
      return state.result;
    },
  },
}));

import { retryStuckItem, stuckItems } from "../../stuckItems";

const BY = { userId: 5, username: "Pat" };

beforeEach(() => {
  state.stuck = true;
  state.where = [];
  state.retried = [];
  state.result = { status: "POSTED" };
});

describe("stuckItems", () => {
  it("lists this org's open POST_FAILED and OVER_CAP payouts, linked to finance's queue and timed from their first failure, or their last write when none is recorded", async () => {
    expect(await stuckItems()).toEqual([
      { id: "7", step: "QuickBooks posting", href: "/income/reconciliation", failedAt: FIRST },
      { id: "8", step: "QuickBooks posting over cap", href: "/income/reconciliation", failedAt: MOVED },
    ]);
    expect(state.where[0]).toEqual({ orgId: "org-1", status: "OPEN", kind: { in: ["POST_FAILED", "OVER_CAP"] } });
  });

  it("carries no error text", async () => {
    const text = JSON.stringify(await stuckItems());
    expect(text).not.toContain("code 6000");
    expect(text).not.toContain("secret fault");
  });
});

describe("retryStuckItem", () => {
  it("runs finance's Retry create for the person who pressed Retry", async () => {
    await expect(retryStuckItem({ id: "7", step: "QuickBooks posting" }, BY)).resolves.toBeUndefined();
    expect(state.retried).toEqual([["org-1", 7, { userId: 5, username: "Pat" }]]);
    expect(state.where[0]).toEqual({ id: 7, orgId: "org-1", status: "OPEN", kind: "POST_FAILED" });
  });

  it("looks for an over-cap payout under its own step", async () => {
    await retryStuckItem({ id: "7", step: "QuickBooks posting over cap" }, { userId: 5, username: null });
    expect(state.where[0]).toMatchObject({ kind: "OVER_CAP" });
    expect(state.retried[0][2]).toEqual({ userId: 5, username: undefined });
  });

  it.each(["POSTED", "MATCHED", "RESOLVED"])("returns when the payout ends %s", async (status) => {
    state.result = { status };
    await expect(retryStuckItem({ id: "7", step: "QuickBooks posting" }, BY)).resolves.toBeUndefined();
  });

  it.each(["OPEN", "WAITING"])("answers 409 with no error text when the payout is left %s", async (status) => {
    state.result = { status };
    await expect(retryStuckItem({ id: "7", step: "QuickBooks posting" }, BY)).rejects.toMatchObject({
      status: 409,
      message: "Retried, and it was not posted; the reconciliation queue shows why",
    });
  });

  it("passes on the Retry create's refusal", async () => {
    state.result = new ServiceError(503, "QuickBooks deposit creation is not available");
    await expect(retryStuckItem({ id: "7", step: "QuickBooks posting" }, BY)).rejects.toMatchObject({ status: 503, message: "QuickBooks deposit creation is not available" });
  });

  it("answers 404 for a payout not stuck at that step, or an unknown step, and retries nothing", async () => {
    state.stuck = false;
    await expect(retryStuckItem({ id: "7", step: "QuickBooks posting" }, BY)).rejects.toMatchObject({ status: 404 });
    state.stuck = true;
    await expect(retryStuckItem({ id: "7", step: "intake" }, BY)).rejects.toMatchObject({ status: 404 });
    expect(state.retried).toEqual([]);
  });

  it.each(["toString", "constructor"])("answers 404 for a step named %s, without looking for a payout", async (step) => {
    await expect(retryStuckItem({ id: "7", step }, BY)).rejects.toMatchObject({ status: 404, message: `No ${step} stuck for payout 7 in income` });
    expect(state.where).toEqual([]);
    expect(state.retried).toEqual([]);
  });
});
