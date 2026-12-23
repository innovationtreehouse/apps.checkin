import { describe, expect, it, vi } from "vitest";
import { QuickBooksClient } from "../client";
import { MAX_CREATES_PER_DAY, MAX_CREATES_PER_RUN, MAX_CREATES_PER_RUN_CEILING, qbGate, readCloseDate, runDrain, todaysSlice } from "../drain";

type Outcome = "posted" | "failed" | "skipped";

const fresh = () => ({ posted: 0, failed: 0, skipped: 0 });
const rows = (n: number) => Array.from({ length: n }, (_, i) => i);

describe("runDrain", () => {
  it("posts every row when nothing stops it", async () => {
    const counts = fresh();
    const stop = await runDrain<number, Outcome>(rows(3), { counts, post: async () => "posted" });
    expect(stop).toBeNull();
    expect(counts.posted).toBe(3);
  });

  it("stops at the run cap, and only with a row still to post", async () => {
    const over = fresh();
    expect(await runDrain<number, Outcome>(rows(MAX_CREATES_PER_RUN + 2), { counts: over, post: async () => "posted" })).toEqual({ by: "count", remaining: 2 });
    expect(over.posted).toBe(MAX_CREATES_PER_RUN);
    expect(await runDrain<number, Outcome>(rows(MAX_CREATES_PER_RUN), { counts: fresh(), post: async () => "posted" })).toBeNull();
  });

  it("checks the daily cap before the run cap", async () => {
    const counts = { ...fresh(), posted: MAX_CREATES_PER_RUN };
    const stop = await runDrain<number, Outcome>(rows(1), { counts, createdToday: MAX_CREATES_PER_DAY - MAX_CREATES_PER_RUN, post: async () => "posted" });
    expect(stop).toEqual({ by: "day", remaining: 1 });
  });

  it("holds a lane with no createdToday to no daily cap", async () => {
    const stop = await runDrain<number, Outcome>(rows(1), { counts: fresh(), post: async () => "posted" });
    expect(stop).toBeNull();
  });

  it("ends the run when the lane's post returns null, tallying nothing", async () => {
    const counts = fresh();
    const stop = await runDrain<number, Outcome>(rows(2), { counts, post: async () => null });
    expect(stop).toEqual({ by: "post", remaining: 2 });
    expect(counts).toEqual(fresh());
  });

  it("lets a throwing post end the run", async () => {
    const post = async (): Promise<Outcome> => {
      throw new Error("boom");
    };
    await expect(runDrain<number, Outcome>(rows(1), { counts: fresh(), post })).rejects.toThrow("boom");
  });

  it("tries a throttled record again once, then ends the run on the second throttle, leaving that record to post", async () => {
    type T = Outcome | "throttled";
    const script: T[] = ["posted", "throttled", "posted", "throttled"];
    const counts = { ...fresh(), throttled: 0 };
    const seen: number[] = [];
    const stop = await runDrain<number, T>(rows(5), {
      counts,
      throttled: "throttled",
      post: async (row) => {
        seen.push(row);
        return script.shift() ?? "posted";
      },
    });
    expect(seen).toEqual([0, 1, 1, 2]);
    expect(stop).toEqual({ by: "throttled", remaining: 3 });
    expect(counts).toMatchObject({ posted: 2, throttled: 2, failed: 0 });
  });

  it("ends the run when the retried record is throttled again", async () => {
    type T = Outcome | "throttled";
    const counts = { ...fresh(), throttled: 0 };
    const stop = await runDrain<number, T>(rows(5), { counts, throttled: "throttled", post: async () => "throttled" });
    expect(stop).toEqual({ by: "throttled", remaining: 5 });
    expect(counts.throttled).toBe(2);
  });

  it("renews the posting slot before each record and before a throttle's retry, and marks a second throttle as a yield", async () => {
    type T = Outcome | "throttled";
    const script: T[] = ["posted", "throttled", "throttled"];
    let renews = 0;
    const turn = { yielded: false, renew: async () => (renews++, true) };
    const stop = await runDrain<number, T>(rows(3), { counts: { ...fresh(), throttled: 0 }, throttled: "throttled", turn, post: async () => script.shift() ?? "posted" });
    expect(stop).toEqual({ by: "throttled", remaining: 2 });
    expect(renews).toBe(3);
    expect(turn.yielded).toBe(true);
  });

  it("stops before the next record once another run holds the slot", async () => {
    let held = 2;
    const turn = { yielded: false, renew: async () => held-- > 0 };
    const counts = fresh();
    const stop = await runDrain<number, Outcome>(rows(5), { counts, turn, post: async () => "posted" });
    expect(stop).toEqual({ by: "slot", remaining: 3 });
    expect(counts.posted).toBe(2);
    expect(turn.yielded).toBe(false);
  });
});

describe("qbGate", () => {
  const on = { at: new Date("2026-09-01T12:00:00Z"), day: "2026-09-01" };
  const after = new Date("2026-09-02T00:00:00Z");

  it("creates nothing on a failed closing-date read", () => {
    expect(qbGate("2026-09-10", { ok: false, error: "x" }, on, after, true)).toEqual({ closedThrough: "2026-09-09", mayCreate: false });
  });

  it("falls back to the day before switch-on with no closing date", () => {
    expect(qbGate("2026-09-10", { ok: true, date: null }, on, after, false)).toEqual({ closedThrough: "2026-08-31", mayCreate: true });
  });

  it("creates a record dated the org's day of an evening switch-on, and nothing dated the day before", () => {
    // 19:30 on 22 December in Chicago, already 23 December in UTC.
    const evening = { at: new Date("2026-12-23T01:30:00Z"), day: "2026-12-22" };
    const gate = qbGate("2026-12-22", { ok: true, date: null }, evening, new Date("2026-12-23T02:00:00Z"), false);
    expect(gate).toEqual({ closedThrough: "2026-12-21", mayCreate: true });
  });

  it("creates nothing with neither date", () => {
    expect(qbGate("2026-09-10", { ok: true, date: null }, null, after, true)).toEqual({ closedThrough: "2026-09-09", mayCreate: false });
  });

  it("lets only a record after switch-on, or finance's book-it, create", () => {
    const close = { ok: true as const, date: "2026-08-15" };
    expect(qbGate("2026-09-10", close, on, on.at, false).mayCreate).toBe(false);
    expect(qbGate("2026-09-10", close, on, on.at, true).mayCreate).toBe(true);
    expect(qbGate("2026-09-10", close, null, after, false).mayCreate).toBe(false);
  });
});

describe("runDrain limits passed by the lane", () => {
  const fresh = () => ({ posted: 0 });
  it("stops at the lane's per-run limit", async () => {
    const counts = fresh();
    expect(await runDrain<number, "posted">([1, 2, 3], { counts, maxCreatesPerRun: 2, post: async () => "posted" })).toEqual({ by: "count", remaining: 1 });
    expect(counts.posted).toBe(2);
  });
  it("holds a per-run limit above the ceiling to the ceiling", async () => {
    const counts = fresh();
    const rows = Array.from({ length: MAX_CREATES_PER_RUN_CEILING + 5 }, (_, i) => i);
    expect(await runDrain<number, "posted">(rows, { counts, maxCreatesPerRun: 500, post: async () => "posted" })).toEqual({ by: "count", remaining: 5 });
    expect(counts.posted).toBe(MAX_CREATES_PER_RUN_CEILING);
  });
  it("stops at the lane's per-day limit", async () => {
    expect(await runDrain<number, "posted">([1], { counts: fresh(), createdToday: 3, maxCreatesPerDay: 3, post: async () => "posted" })).toEqual({ by: "day", remaining: 1 });
  });
});

describe("todaysSlice", () => {
  it.each([26, 60, 101])("checks every one of %i entries within ceil(n / cap) days, never more than the cap a day", (n) => {
    const first = Date.parse("2026-12-30T12:00:00Z");
    const seen = new Set<number>();
    for (let day = 0; day < Math.ceil(n / 25); day++) {
      const slice = todaysSlice(rows(n), 25, new Date(first + day * 86_400_000));
      expect(slice).toHaveLength(25);
      slice.forEach((id) => seen.add(id));
    }
    expect(seen.size).toBe(n);
  });

  it("checks every entry each day when they fit the cap", () => {
    expect(todaysSlice(rows(25), 25)).toEqual(rows(25));
  });
});

describe("readCloseDate", () => {
  const reading = (bookCloseDate: () => Promise<string | null>) => {
    const client = new QuickBooksClient({ current: async () => "tok" }, { env: "sandbox", realmId: "123" });
    vi.spyOn(client, "bookCloseDate").mockImplementation(bookCloseDate);
    return readCloseDate(client);
  };

  it("tells no closing date apart from one that could not be read, so a failed read never opens the books", async () => {
    expect(await reading(async () => "2026-05-31")).toEqual({ ok: true, date: "2026-05-31" });
    expect(await reading(async () => null)).toEqual({ ok: true, date: null });
    const failed = await reading(() => Promise.reject(new Error("QuickBooks is down")));
    expect(failed.ok).toBe(false);
    const on = { at: new Date("2026-06-01T00:00:00Z"), day: "2026-06-01" };
    expect(qbGate("2026-06-10", failed, on, new Date("2026-06-09T00:00:00Z"), true).mayCreate).toBe(false);
  });
});
