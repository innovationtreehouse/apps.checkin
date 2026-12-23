import { afterEach, describe, expect, it, vi } from "vitest";
import { createGmailProbe, GOOGLE_TOKENINFO_URL } from "../../lib/gmail";

afterEach(() => {
  vi.unstubAllGlobals();
});

type Call = [string, RequestInit | undefined];
const stub = (res: () => Response) => {
  const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async () => res());
  vi.stubGlobal("fetch", fetchMock);
  return (i = 0) => fetchMock.mock.calls[i] as Call;
};
const probe = () => createGmailProbe("receipts@example.org", async () => "token");

describe("createGmailProbe", () => {
  it("posts the token to tokeninfo, never in the URL, and splits its scopes", async () => {
    const call = stub(() => new Response(JSON.stringify({ scope: "a b", email: "receipts@example.org" })));
    expect(await probe().tokenInfo()).toEqual({ scopes: ["a", "b"], email: "receipts@example.org" });
    const [url, init] = call();
    expect(url).toBe(GOOGLE_TOKENINFO_URL);
    expect(init?.method).toBe("POST");
    expect(String(init?.body)).toBe("access_token=token");
  });

  it("lists the mailbox's label ids", async () => {
    const call = stub(() => new Response(JSON.stringify({ labels: [{ id: "SENT" }, { id: "TRASH" }] })));
    expect(await probe().labelIds()).toEqual(["SENT", "TRASH"]);
    expect(new URL(call()[0]).pathname).toBe("/gmail/v1/users/receipts%40example.org/labels");
  });

  it.each([
    [{ messages: [{ id: "m1" }] }, true],
    [{}, false],
  ])("asks for one message older than the given days (%j answers %s)", async (body, expected) => {
    const call = stub(() => new Response(JSON.stringify(body)));
    expect(await probe().hasMailOlderThan(30)).toBe(expected);
    const url = new URL(call()[0]);
    expect(url.pathname).toBe("/gmail/v1/users/receipts%40example.org/messages");
    expect(url.searchParams.get("q")).toBe("older_than:30d");
    expect(url.searchParams.get("maxResults")).toBe("1");
  });

  it("sends a label change naming no label and reports only the status", async () => {
    const call = stub(() => new Response("{}", { status: 403 }));
    expect(await probe().labelChangeStatus("m/1")).toBe(403);
    const [url, init] = call();
    expect(new URL(url).pathname).toBe("/gmail/v1/users/receipts%40example.org/messages/m%2F1/modify");
    expect(JSON.parse(String(init?.body))).toEqual({ addLabelIds: [], removeLabelIds: [] });
  });

  it("names the status of a refused read, never the body", async () => {
    stub(() => new Response(JSON.stringify({ error: { message: "secret detail" } }), { status: 401 }));
    await expect(probe().labelIds()).rejects.toThrow("Gmail request failed: 401");
  });
});
