import { afterEach, describe, expect, it, vi } from "vitest";
import { api, lastPage } from "../../components/api";

function stubFetch(status: number, body: string) {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body, { status })));
}

describe("api()", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("returns the parsed body on success", async () => {
    stubFetch(200, JSON.stringify([{ id: 1 }]));
    await expect(api("/items")).resolves.toEqual([{ id: 1 }]);
  });

  it("surfaces the JSON error message on failure", async () => {
    stubFetch(403, JSON.stringify({ error: "Forbidden" }));
    await expect(api("/items")).rejects.toThrow("Forbidden");
  });

  it("falls back to the fixed text for a non-JSON error body", async () => {
    stubFetch(500, "<html>Internal Server Error</html>");
    await expect(api("/items")).rejects.toMatchObject({ message: "Something went wrong. Try again.", status: 500 });
  });

  it("rejects a non-JSON success body instead of returning it", async () => {
    stubFetch(200, "<html>sign in</html>");
    await expect(api("/items")).rejects.toMatchObject({ message: "Something went wrong. Try again.", status: 200 });
  });
});

describe("api() and the nav pills", () => {
  afterEach(() => vi.unstubAllGlobals());

  async function pillRefetches(status: number, method?: string) {
    const page = new EventTarget();
    const refetch = vi.fn();
    page.addEventListener("nav-counts-mutated", refetch);
    vi.stubGlobal("window", page);
    stubFetch(status, "{}");
    await api("/items", { method }).catch(() => undefined);
    return refetch.mock.calls.length;
  }

  it("refetches them after a successful write only", async () => {
    expect(await pillRefetches(200, "POST")).toBe(1);
    expect(await pillRefetches(200)).toBe(0);
    expect(await pillRefetches(409, "POST")).toBe(0);
  });
});

describe("lastPage()", () => {
  it("is at least 1 and rounds partial pages up", () => {
    expect(lastPage(0, 50)).toBe(1);
    expect(lastPage(50, 50)).toBe(1);
    expect(lastPage(51, 50)).toBe(2);
  });
});
