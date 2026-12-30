import { staleWhileRevalidate, clearStaleCache } from "@/lib/staleCache";

beforeEach(() => clearStaleCache());

describe("staleWhileRevalidate", () => {
    it("computes on miss and serves fresh within the window", async () => {
        const fn = jest.fn().mockResolvedValue("v1");
        expect(await staleWhileRevalidate("k", 1000, fn)).toEqual({ value: "v1", stale: false });
        expect(await staleWhileRevalidate("k", 1000, fn)).toEqual({ value: "v1", stale: false });
        expect(fn).toHaveBeenCalledTimes(1);
    });

    it("shares one read between concurrent misses", async () => {
        const fn = jest.fn().mockResolvedValue("v1");
        await Promise.all([staleWhileRevalidate("k", 1000, fn), staleWhileRevalidate("k", 1000, fn)]);
        expect(fn).toHaveBeenCalledTimes(1);
    });

    describe("with an expired copy", () => {
        const HOUR = 60 * 60 * 1000;

        beforeEach(async () => {
            jest.useFakeTimers();
            await staleWhileRevalidate("k", 1000, async () => "v1");
            jest.advanceTimersByTime(HOUR);
        });
        afterEach(() => jest.useRealTimers());

        const answersAfter = (ms: number) =>
            jest.fn(() => new Promise<string>((resolve) => { setTimeout(() => resolve("v2"), ms); }));

        it("serves the fresh read, not the copy, when it answers in time", async () => {
            const fn = answersAfter(2_400);
            // Two concurrent expired reads share one refresh.
            const both = Promise.all([staleWhileRevalidate("k", 1000, fn), staleWhileRevalidate("k", 1000, fn)]);
            await jest.advanceTimersByTimeAsync(2_400);
            expect(await both).toEqual([{ value: "v2", stale: false }, { value: "v2", stale: false }]);
            expect(fn).toHaveBeenCalledTimes(1);
            expect(jest.getTimerCount()).toBe(0);
        });

        it("serves the copy after 2.5 seconds, and the slow read still updates it", async () => {
            const fn = answersAfter(30_000);
            const settled = jest.fn();
            const first = staleWhileRevalidate("k", 1000, fn);
            void first.then(settled);
            await jest.advanceTimersByTimeAsync(2_499);
            expect(settled).not.toHaveBeenCalled();
            await jest.advanceTimersByTimeAsync(1);
            expect(await first).toEqual({ value: "v1", stale: true });

            // A later request joins the read still in flight instead of starting another.
            const second = staleWhileRevalidate("k", 1000, fn);
            await jest.advanceTimersByTimeAsync(2_500);
            expect(await second).toEqual({ value: "v1", stale: true });
            expect(fn).toHaveBeenCalledTimes(1);

            await jest.advanceTimersByTimeAsync(25_000);
            expect(await staleWhileRevalidate("k", 1000, fn)).toEqual({ value: "v2", stale: false });
            expect(fn).toHaveBeenCalledTimes(1);
        });

        it("serves the copy at once when the read fails, and the next request tries again", async () => {
            const fn = jest.fn().mockRejectedValueOnce(new Error("timeout exceeded when trying to connect")).mockResolvedValue("v2");
            expect(await staleWhileRevalidate("k", 1000, fn)).toEqual({ value: "v1", stale: true });
            expect(await staleWhileRevalidate("k", 1000, fn)).toEqual({ value: "v2", stale: false });
        });

        it("serves the copy when the read fails after the wait", async () => {
            const fn = jest.fn(() => new Promise<string>((_, reject) => { setTimeout(() => reject(new Error("late")), 5_000); }));
            const result = staleWhileRevalidate("k", 1000, fn);
            await jest.advanceTimersByTimeAsync(5_000);
            expect(await result).toEqual({ value: "v1", stale: true });
        });
    });

    it("propagates the failure when there is no cache to fall back on", async () => {
        const fn = jest.fn().mockRejectedValue(new Error("boom"));
        await expect(staleWhileRevalidate("k", 1000, fn)).rejects.toThrow("boom");
    });
});
