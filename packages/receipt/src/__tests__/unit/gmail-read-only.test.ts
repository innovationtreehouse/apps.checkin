import { afterEach, describe, expect, it, vi } from "vitest";
import { createGmailReader, GMAIL_API_HOST } from "../../lib/gmail";

afterEach(() => {
  vi.unstubAllGlobals();
});

const USER = "/gmail/v1/users/receipts%40example.org";

/** Every request the reader may make: a GET to one of these paths on the Gmail API host. */
const ALLOWED: { name: string; path: RegExp }[] = [
  { name: "list messages", path: new RegExp(`^${USER}/messages$`) },
  { name: "get one message", path: new RegExp(`^${USER}/messages/[^/]+$`) },
  { name: "read history", path: new RegExp(`^${USER}/history$`) },
  { name: "read profile", path: new RegExp(`^${USER}/profile$`) },
];

/** The reader's methods; a new one fails the guard until it is exercised below. */
const READER_METHODS = ["currentHistoryId", "getRaw", "history", "listRecent"];

type Recorded = { method: string; url: URL; hasBody: boolean };

/** A Gmail stand-in that answers each allowed path with a valid page, and records every request. */
function stubGmail(): Recorded[] {
  const recorded: Recorded[] = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const method = (init.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    recorded.push({ method, url, hasBody: init.body != null });
    const json = (body: unknown) => new Response(JSON.stringify(body));
    const path = url.pathname;
    if (path.endsWith("/messages")) {
      return url.searchParams.has("pageToken") ? json({ messages: [{ id: "m2" }] }) : json({ messages: [{ id: "m1" }], nextPageToken: "p2" });
    }
    if (path.endsWith("/history")) {
      return url.searchParams.has("pageToken")
        ? json({ history: [{ id: "11", messagesAdded: [{ message: { id: "m3" } }] }], historyId: "11" })
        : json({ history: [{ id: "10", messagesAdded: [{ message: { id: "m2" } }] }], historyId: "11", nextPageToken: "h2" });
    }
    if (path.endsWith("/profile")) return json({ historyId: "9" });
    if (/\/messages\/[^/]+$/.test(path)) return json({ raw: Buffer.from("From: a@example.org\r\n\r\nhi").toString("base64url"), internalDate: "1700000000000" });
    return new Response(null, { status: 404 });
  });
  return recorded;
}

describe("createGmailReader is read-only", () => {
  it("exposes only the methods this guard exercises", () => {
    const reader = createGmailReader("receipts@example.org", async () => "token");
    const methods = Object.entries(reader)
      .filter(([, value]) => typeof value === "function")
      .map(([key]) => key)
      .sort();
    expect(methods).toEqual(READER_METHODS);
  });

  it("makes only GETs, with no body, to the allowed Gmail paths across a full poll", async () => {
    const recorded = stubGmail();
    const reader = createGmailReader("receipts@example.org", async () => "token");

    const position = await reader.currentHistoryId();
    const ids = await reader.listRecent(3);
    let page = await reader.history(position);
    while (page.status === "page" && page.nextPageToken) page = await reader.history(position, page.nextPageToken);
    for (const id of ids) await reader.getRaw(id);

    for (const { method, url, hasBody } of recorded) {
      const where = `${method} ${url.host}${url.pathname}`;
      expect(method, where).toBe("GET");
      expect(hasBody, where).toBe(false);
      expect(url.protocol, where).toBe("https:");
      expect(url.host, where).toBe(GMAIL_API_HOST);
      expect(
        ALLOWED.some((a) => a.path.test(url.pathname)),
        `${where} is not one of: ${ALLOWED.map((a) => a.name).join(", ")}`,
      ).toBe(true);
    }
    // Every method ran, and paging followed both continuation tokens.
    expect(ids).toEqual(["m2", "m1"]);
    expect(recorded.length).toBe(7);
  });

  it("asks for one message only as format=raw", async () => {
    const recorded = stubGmail();
    await createGmailReader("receipts@example.org", async () => "token").getRaw("m1");
    expect(recorded.map((r) => r.url.searchParams.get("format"))).toEqual(["raw"]);
  });
});
