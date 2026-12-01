import { afterEach, describe, expect, it, vi } from "vitest";
import { createGmailReader } from "../../lib/gmail";

afterEach(() => {
  vi.unstubAllGlobals();
});

const reader = () => createGmailReader("receipts@example.org", async () => "token");

function answer(body: unknown, status = 200) {
  const fetchMock = vi.fn<(url: string) => Promise<Response>>(async () => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const added = (id: string, labelIds?: string[]) => ({ message: { id, threadId: "t", labelIds } });
const removed = (id: string, removedLabels: string[], labelIds?: string[]) => ({ message: { id, threadId: "t", labelIds }, labelIds: removedLabels });

describe("createGmailReader.history", () => {
  it("asks for added messages and removed labels after the start ID, a page at a time", async () => {
    const fetchMock = answer({ historyId: "1650" });

    await reader().history("1000", "page-2");

    const url = new URL(fetchMock.mock.calls[0][0]);
    expect(url.pathname).toBe("/gmail/v1/users/receipts%40example.org/history");
    expect(url.searchParams.get("startHistoryId")).toBe("1000");
    expect(url.searchParams.getAll("historyTypes")).toEqual(["messageAdded", "labelRemoved"]);
    expect(url.searchParams.get("pageToken")).toBe("page-2");
    expect(url.searchParams.get("maxResults")).toBe("500");
  });

  it("leaves the page token off the first page", async () => {
    const fetchMock = answer({ historyId: "1650" });

    await reader().history("1000");

    expect(new URL(fetchMock.mock.calls[0][0]).searchParams.has("pageToken")).toBe(false);
  });

  it("returns each record's own ID in Gmail's order, with the mailbox's ID and the next page", async () => {
    answer({
      history: [
        { id: "1001", messagesAdded: [added("a", ["INBOX"])] },
        { id: "1002", messages: [{ id: "a", threadId: "t" }] },
        { id: "1003", messagesAdded: [added("b", ["INBOX"]), added("c")] },
      ],
      historyId: "1650",
      nextPageToken: "next",
    });

    expect(await reader().history("1000")).toEqual({
      status: "page",
      records: [
        { id: "1001", arrivals: ["a"] },
        { id: "1002", arrivals: [] },
        { id: "1003", arrivals: ["b", "c"] },
      ],
      mailboxHistoryId: "1650",
      nextPageToken: "next",
    });
  });

  it("reads a mailbox with no changes as an empty last page", async () => {
    answer({ historyId: "1650" });

    expect(await reader().history("1650")).toEqual({ status: "page", records: [], mailboxHistoryId: "1650", nextPageToken: undefined });
  });

  it("leaves out sent mail, drafts, and mail added straight to Spam or Trash", async () => {
    answer({
      history: [
        {
          id: "1001",
          messagesAdded: [added("sent", ["SENT"]), added("draft", ["DRAFT"]), added("spam", ["SPAM"]), added("trash", ["TRASH", "INBOX"]), added("archived", ["CATEGORY_UPDATES"])],
        },
      ],
      historyId: "1001",
    });

    expect(await reader().history("1000")).toMatchObject({ records: [{ id: "1001", arrivals: ["archived"] }] });
  });

  it("counts mail taken out of Spam or Trash as arriving", async () => {
    answer({
      history: [
        { id: "1001", labelsRemoved: [removed("from-spam", ["SPAM"], ["INBOX"])] },
        { id: "1002", labelsRemoved: [removed("from-trash", ["TRASH"], ["INBOX"])] },
      ],
      historyId: "1002",
    });

    expect(await reader().history("1000")).toMatchObject({
      records: [
        { id: "1001", arrivals: ["from-spam"] },
        { id: "1002", arrivals: ["from-trash"] },
      ],
    });
  });

  it("ignores other labels coming off, such as a message being read", async () => {
    answer({ history: [{ id: "1001", labelsRemoved: [removed("read", ["UNREAD"], ["INBOX"])] }], historyId: "1001" });

    expect(await reader().history("1000")).toMatchObject({ records: [{ id: "1001", arrivals: [] }] });
  });

  it("leaves out a message taken out of Spam but still in Trash, or out of Trash into Spam", async () => {
    answer({
      history: [
        { id: "1001", labelsRemoved: [removed("still-trash", ["SPAM"], ["TRASH"]), removed("to-spam", ["TRASH"], ["SPAM"]), removed("sent", ["TRASH"], ["SENT"])] },
      ],
      historyId: "1001",
    });

    expect(await reader().history("1000")).toMatchObject({ records: [{ id: "1001", arrivals: [] }] });
  });

  it("lists a message once when one record both adds it and takes Spam off it", async () => {
    answer({ history: [{ id: "1001", messagesAdded: [added("a", ["INBOX"])], labelsRemoved: [removed("a", ["SPAM"], ["INBOX"])] }], historyId: "1001" });

    expect(await reader().history("1000")).toMatchObject({ records: [{ id: "1001", arrivals: ["a"] }] });
  });

  it("reports an expired start ID when Gmail answers 404", async () => {
    answer({ error: { code: 404, message: "Requested entity was not found." } }, 404);

    expect(await reader().history("1")).toEqual({ status: "expired" });
  });

  it("reports an expired start ID when Gmail answers 400 naming it", async () => {
    answer({ error: { code: 400, message: "Invalid startHistoryId" } }, 400);

    expect(await reader().history("1")).toEqual({ status: "expired" });
  });

  it("fails any other 400 as a bug, not as expired history", async () => {
    answer({ error: { code: 400, message: "Invalid pageToken" } }, 400);

    await expect(reader().history("1000", "bad")).rejects.toMatchObject({ kind: "bug", message: "Gmail request failed: 400" });
  });

  it("fails a 400 with no readable body as a bug", async () => {
    vi.stubGlobal("fetch", async () => new Response("<html>", { status: 400 }));

    await expect(reader().history("1000")).rejects.toMatchObject({ kind: "bug" });
  });

  it("fails lost access as a connection error, never as expired history", async () => {
    answer({ error: { code: 401, message: "Invalid startHistoryId" } }, 401);

    await expect(reader().history("1000")).rejects.toMatchObject({ kind: "connection" });
  });

  it("refuses a record whose ID is not a history ID", async () => {
    answer({ history: [{ id: "abc" }], historyId: "1650" });

    await expect(reader().history("1000")).rejects.toMatchObject({ kind: "bug" });
  });
});

describe("createGmailReader.currentHistoryId", () => {
  it("reads the history ID from the mailbox's profile", async () => {
    const fetchMock = answer({ emailAddress: "receipts@example.org", messagesTotal: 3, historyId: "1760" });

    expect(await reader().currentHistoryId()).toBe("1760");
    expect(new URL(fetchMock.mock.calls[0][0]).pathname).toBe("/gmail/v1/users/receipts%40example.org/profile");
  });

  it("fails when Gmail is busy, as a system error", async () => {
    answer({}, 503);

    await expect(reader().currentHistoryId()).rejects.toMatchObject({ kind: "system" });
  });

  it("refuses a profile with no history ID as a bug", async () => {
    answer({ emailAddress: "receipts@example.org" });

    await expect(reader().currentHistoryId()).rejects.toMatchObject({ kind: "bug" });
  });
});
