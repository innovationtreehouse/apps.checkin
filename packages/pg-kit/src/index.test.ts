/**
 * Unit tests for the Postgres kit, with no database: a fake session answers the try-lock,
 * and `createLazyPrisma` is driven with a stub builder. Cross-session lock exclusion against
 * real Postgres lives in the monitoring-db and s-ingest-core integration tiers.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

import {
  createLazyPrisma,
  isUniqueConstraintError,
  isRecordNotFoundError,
  dbFailureKind,
  isDbUnavailableError,
  retryOnUniqueRace,
  withAdvisoryLock,
  ConcurrentRunError,
} from "./index";

const ENV = "PG_KIT_TEST_DATABASE_URL";
const KEY = "__pgKitTestPrisma";

class FakeClient {
  constructor(public readonly url: string) {}
  ping() {
    return this.url;
  }
}

describe("createLazyPrisma", () => {
  beforeEach(() => {
    delete (globalThis as Record<string, unknown>)[KEY];
    delete process.env[ENV];
  });

  it("builds nothing until first use, then builds once from the env var", () => {
    const build = vi.fn((url: string) => new FakeClient(url));
    const { prisma, getPrisma } = createLazyPrisma(ENV, build, KEY);
    expect(build).not.toHaveBeenCalled();

    process.env[ENV] = "postgresql://env-host/db";
    expect(prisma.ping()).toBe("postgresql://env-host/db");
    expect(getPrisma()).toBe(getPrisma());
    expect(build).toHaveBeenCalledOnce();
  });

  it("prefers an explicit connection string and memoizes on globalThis", () => {
    process.env[ENV] = "postgresql://env-host/db";
    const { getPrisma } = createLazyPrisma(ENV, (url) => new FakeClient(url), KEY);
    const c = getPrisma("postgresql://explicit-host/db");
    expect(c.url).toBe("postgresql://explicit-host/db");
    expect((globalThis as Record<string, unknown>)[KEY]).toBe(c);
  });

  it("answers `in` for the client's own properties", () => {
    process.env[ENV] = "postgresql://env-host/db";
    const { prisma } = createLazyPrisma(ENV, (url) => new FakeClient(url), KEY);
    expect(["ping" in prisma, "url" in prisma, "$transaction" in prisma]).toEqual([true, true, false]);
  });

  it("throws naming the env var when no URL is available", () => {
    const { getPrisma } = createLazyPrisma(ENV, (url) => new FakeClient(url), KEY);
    expect(() => getPrisma()).toThrow(new RegExp(ENV));
  });
});

describe("Prisma error detection", () => {
  it("matches by code, whichever client instance threw it", () => {
    expect(isUniqueConstraintError({ code: "P2002" })).toBe(true);
    expect(isUniqueConstraintError({ code: "P2025" })).toBe(false);
    expect(isUniqueConstraintError(null)).toBe(false);
    expect(isRecordNotFoundError({ code: "P2025" })).toBe(true);
    expect(isRecordNotFoundError("P2025")).toBe(false);
  });

  it("retryOnUniqueRace retries once on P2002 and rethrows anything else", async () => {
    const op = vi.fn().mockRejectedValueOnce({ code: "P2002" }).mockResolvedValueOnce("row");
    await expect(retryOnUniqueRace(op)).resolves.toBe("row");
    expect(op).toHaveBeenCalledTimes(2);

    const boom = new Error("boom");
    await expect(retryOnUniqueRace(vi.fn().mockRejectedValue(boom))).rejects.toBe(boom);
  });
});

describe("withAdvisoryLock", () => {
  const session = { query: vi.fn(), end: vi.fn() };
  const open = vi.fn(async () => session);

  beforeEach(() => {
    vi.clearAllMocks();
    session.end.mockResolvedValue(undefined);
  });

  it("takes the session lock on its own connection, runs fn, and ends the session", async () => {
    session.query.mockResolvedValue({ rows: [{ locked: true }] });
    const fn = vi.fn().mockResolvedValue("ok");

    expect(await withAdvisoryLock("k", fn, open)).toBe("ok");
    expect(open).toHaveBeenCalledOnce();
    expect(session.query).toHaveBeenCalledOnce();
    expect(session.query.mock.calls[0][0]).toContain("pg_try_advisory_lock");
    expect(session.query.mock.calls[0][1]).toEqual(["k"]);
    expect(fn).toHaveBeenCalledOnce();
    expect(session.end).toHaveBeenCalledOnce();
  });

  it("throws ConcurrentRunError without running fn when the lock is held, and still ends", async () => {
    session.query.mockResolvedValue({ rows: [{ locked: false }] });
    const fn = vi.fn();
    const run = withAdvisoryLock("mykey", fn, open);

    await expect(run).rejects.toBeInstanceOf(ConcurrentRunError);
    await expect(run).rejects.toMatchObject({ lockKey: "mykey", name: "ConcurrentRunError" });
    expect(fn).not.toHaveBeenCalled();
    expect(session.end).toHaveBeenCalledOnce();
  });

  it("rethrows fn's error and ends the session, which releases the lock", async () => {
    session.query.mockResolvedValue({ rows: [{ locked: true }] });

    await expect(withAdvisoryLock("k", vi.fn().mockRejectedValue(new Error("boom")), open)).rejects.toThrow("boom");
    expect(session.end).toHaveBeenCalledOnce();
  });

  it("returns fn's result even when ending the session fails", async () => {
    session.query.mockResolvedValue({ rows: [{ locked: true }] });
    session.end.mockRejectedValue(new Error("socket gone"));

    await expect(withAdvisoryLock("k", vi.fn().mockResolvedValue(7), open)).resolves.toBe(7);
  });
});

describe("isDbUnavailableError", () => {
  it("matches P1001, P2024 and both pg connect-timeout messages", () => {
    expect(isDbUnavailableError({ code: "P1001" })).toBe(true);
    expect(isDbUnavailableError({ code: "P2024" })).toBe(true);
    expect(isDbUnavailableError(new Error("timeout exceeded when trying to connect"))).toBe(true);
    expect(isDbUnavailableError(new Error("Connection terminated due to connection timeout"))).toBe(true);
  });

  it("rejects mid-query drops and unrelated errors, so a retried write never ran twice", () => {
    expect(isDbUnavailableError(new Error("Connection terminated unexpectedly"))).toBe(false);
    expect(isDbUnavailableError({ code: "P2002" })).toBe(false);
    expect(isDbUnavailableError(null)).toBe(false);
  });

  it.each(["P1000", "P1003", "P1008", "P1010", "P1011", "P1017", "P2037"])("does not retry %s", (code) => {
    expect(isDbUnavailableError({ code })).toBe(false);
  });
});

describe("dbFailureKind", () => {
  it.each([
    ["P1001", "system"],
    ["P2024", "system"],
    ["P1008", "system"],
    ["P1017", "system"],
    ["P2037", "system"],
    ["P1000", "connection"],
    ["P1010", "connection"],
    ["P1011", "connection"],
    ["P1003", "settings"],
  ])("sorts %s as %s", (code, kind) => {
    expect(dbFailureKind({ code })).toBe(kind);
  });

  it("sorts the pg pool's connect timeout as system", () => {
    expect(dbFailureKind(new Error("timeout exceeded when trying to connect"))).toBe("system");
  });

  it.each([["P2002"], ["P2025"], ["P2021"], [undefined]])("leaves %s unsorted", (code) => {
    expect(dbFailureKind({ code })).toBeUndefined();
  });

  it("leaves a non-object unsorted", () => {
    expect(dbFailureKind(null)).toBeUndefined();
  });
});
