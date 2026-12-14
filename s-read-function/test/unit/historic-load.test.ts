/**
 * The one-time historic load: its env guards, the S3 read, and that it reaches the same
 * attributed inject core as the `inject` command. S3, the sync_run wrapper and projection
 * are faked; injectFile is the real library function, so its guards run on the fetched file.
 */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, it, expect, vi, beforeEach } from "vitest";

const m = vi.hoisted(() => ({
  send: vi.fn(),
  withSyncRun: vi.fn(),
  loadCutoverDate: vi.fn(),
  storeId: "dev-store.myshopify.com",
  runScope: "",
}));

vi.mock("@aws-sdk/client-s3", () => ({
  S3Client: class {
    send = m.send;
  },
  GetObjectCommand: class {
    constructor(readonly input: { Bucket: string; Key: string }) {}
  },
}));

vi.mock("../../../packages/s-ingest-core/src/ingest/ingestNode.js", () => ({
  ingestNode: vi.fn(async (_prisma: unknown, input: { node: { id: string } }) => ({
    rawEventId: 1n,
    shopifyGid: input.node.id,
    occurredAt: null,
    inserted: true,
    payloadChanged: true,
  })),
}));

vi.mock("@checkin/s-ingest-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@checkin/s-ingest-core")>();
  const none = async () => [];
  return {
    ...actual,
    prisma: {
      store: { findUnique: async () => null },
      syncRun: { findUnique: async () => ({ kind: actual.SyncKind.ADMIN, objectScope: m.runScope }) },
      shopOrder: { findMany: none },
      shopPayout: { findMany: none },
      shopBalanceTransaction: { findMany: none },
      shopRefund: { findMany: none },
    },
    loadDbConfig: () => ({ storeId: m.storeId }),
    loadCutoverDate: m.loadCutoverDate,
    withSyncRun: m.withSyncRun,
    injectFile: vi.fn(actual.injectFile),
  };
});

import { injectFile, SyncKind, PROD_STORE_DOMAIN } from "@checkin/s-ingest-core";
import { ingestNode } from "../../../packages/s-ingest-core/src/ingest/ingestNode.js";
import { loadHistoricLoadEnv, runHistoricLoad, runInject, type HistoricLoadEnv } from "../../src/inject.js";

// One payout issued 2026-02-05T00:00:00Z and two balance transactions dated before it.
const FIXTURE = fileURLToPath(new URL("../../../packages/s-ingest-core/test/fixtures/payout-with-refund.json", import.meta.url));
const LATEST_RECORD = new Date("2026-02-05T00:00:00Z");

const ENV = {
  HISTORIC_LOAD_BUCKET: "historic-bucket",
  HISTORIC_LOAD_KEY: "exports/fixtures.json",
  HISTORIC_LOAD_REASON: "historic CSV load",
  HISTORIC_LOAD_ACTOR: "owner",
};
const LOAD: HistoricLoadEnv = { bucket: "historic-bucket", key: "exports/fixtures.json", reason: "historic CSV load", actor: "owner" };

beforeEach(async () => {
  vi.clearAllMocks();
  const body = await readFile(FIXTURE, "utf8");
  m.send.mockResolvedValue({ Body: { transformToString: async () => body } });
  m.storeId = "dev-store.myshopify.com";
  m.withSyncRun.mockImplementation((_p, _s, _k, scope, fn) => {
    m.runScope = scope;
    return fn(77n);
  });
  m.loadCutoverDate.mockReturnValue(new Date("2026-03-01T00:00:00Z"));
});

describe("loadHistoricLoadEnv", () => {
  it("reads all four settings", () => {
    expect(loadHistoricLoadEnv(ENV)).toEqual(LOAD);
  });

  it.each(Object.keys(ENV))("refuses when %s is unset", (name) => {
    const env = { ...ENV, [name]: undefined };
    expect(() => loadHistoricLoadEnv(env)).toThrow(`historic-load refused: ${name} is required`);
  });

  it.each(["HISTORIC_LOAD_REASON", "HISTORIC_LOAD_ACTOR"])("refuses a blank %s", (name) => {
    expect(() => loadHistoricLoadEnv({ ...ENV, [name]: "   " })).toThrow(`${name} is required`);
  });
});

describe("runHistoricLoad", () => {
  it("reads the object named by bucket and key", async () => {
    await runHistoricLoad(LOAD);

    expect(m.send).toHaveBeenCalledOnce();
    expect(m.send.mock.calls[0][0].input).toEqual({ Bucket: "historic-bucket", Key: "exports/fixtures.json" });
  });

  it("injects through the CLI's core: an attributed ADMIN historic-load run, historic, never a test load", async () => {
    const cutover = new Date("2026-03-01T00:00:00Z");
    m.loadCutoverDate.mockReturnValue(cutover);

    const summary = await runHistoricLoad(LOAD);

    expect(m.withSyncRun).toHaveBeenCalledWith(expect.anything(), "dev-store.myshopify.com", SyncKind.ADMIN, "historic-load", expect.any(Function), {
      actor: "owner",
      reason: "historic CSV load",
    });
    expect(injectFile).toHaveBeenCalledWith(expect.anything(), expect.any(String), {
      storeId: "dev-store.myshopify.com",
      test: false,
      syncRunId: 77n,
      historicCutover: cutover,
    });
    expect(summary).toMatchObject({
      file: "s3://historic-bucket/exports/fixtures.json",
      source: "HAND_LOADED",
      historic: true,
      count: 3,
      actor: "owner",
      reason: "historic CSV load",
    });
  });

  it("refuses the whole file when a record is dated on or after the cutover", async () => {
    m.loadCutoverDate.mockReturnValue(LATEST_RECORD);

    await expect(runHistoricLoad(LOAD)).rejects.toThrow(/1 GID\(s\) are not dated before the cutover/);
    expect(ingestNode).not.toHaveBeenCalled();
  });

  it("refuses an object with no body before injecting", async () => {
    m.send.mockResolvedValue({});

    await expect(runHistoricLoad(LOAD)).rejects.toThrow(/has no body/);
    expect(m.withSyncRun).not.toHaveBeenCalled();
  });
});

describe("the production copy", () => {
  beforeEach(() => {
    m.storeId = PROD_STORE_DOMAIN;
  });

  it("accepts the historic load", async () => {
    const summary = await runHistoricLoad(LOAD);
    expect(summary).toMatchObject({ count: 3, historic: true });
  });

  it("refuses CLI inject --historic, though every record predates the cutover", async () => {
    await expect(
      runInject({ file: FIXTURE, test: false, historic: true, actor: "cli:op", reason: "pre-cutover fix" }),
    ).rejects.toThrow("inject refused: hand-loading is not allowed into the production copy");
    expect(ingestNode).not.toHaveBeenCalled();
  });
});
