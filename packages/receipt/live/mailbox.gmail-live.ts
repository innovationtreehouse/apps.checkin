// GMAIL-01 and 03 to 08: what the token and the mailbox's lists answer. Read-only: no call here
// labels, moves, deletes or sends. A failure names the status or count seen, never a body.
import { describe, expect, it } from "vitest";
import { createGmailReader } from "../src/lib/gmail";
import { READONLY_SCOPE, live } from "./target";

const { mailbox, token, reader, probe } = live();
// Well past Gmail's week of history: a mailbox with mail this old no longer keeps id 1.
const OLD_MAILBOX_DAYS = 30;

describe("the token", () => {
  it("[GMAIL-01] carries exactly gmail.readonly and names no other mailbox", async () => {
    const { scopes, email } = await probe.tokenInfo();
    expect(scopes).toEqual([READONLY_SCOPE]);
    if (email !== undefined) expect(email.toLowerCase()).toBe(mailbox);
  });

  it("[GMAIL-03] a request naming another mailbox as the Gmail user is refused", async () => {
    const err = await createGmailReader("vendorcheck-other@example.com", token).currentHistoryId().then(
      () => null,
      (e: unknown) => e,
    );
    expect(String(err)).toMatch(/Gmail request failed: 4\d\d/);
  });
});

describe("history", () => {
  it("[GMAIL-04] the profile's historyId is a decimal unsigned 64-bit number", async () => {
    const id = await reader.currentHistoryId();
    expect(id).toMatch(/^\d+$/);
    expect(BigInt(id) < 2n ** 64n).toBe(true);
  });

  it("[GMAIL-05] history from start id 1 answers as expired", async (ctx) => {
    const answer = await reader.history("1");
    // Gmail refuses only ids it no longer keeps, so a mailbox younger than its history still accepts id 1.
    if (answer.status === "page" && !(await probe.hasMailOlderThan(OLD_MAILBOX_DAYS))) ctx.skip();
    expect(answer).toEqual({ status: "expired" });
  });

  it("[GMAIL-06] a history page holds at most 500 records, oldest first", async () => {
    const current = BigInt(await reader.currentHistoryId());
    // ponytail: 1,000 ids back usually lands inside Gmail's week of history; past it, read from now.
    const back = current > 1000n ? String(current - 1000n) : "1";
    const tried = await reader.history(back);
    const page = tried.status === "page" ? tried : await reader.history(String(current));
    expect(page.status).toBe("page");
    if (page.status !== "page") return;
    const ids = page.records.map((r) => BigInt(r.id));
    expect(ids.length).toBeLessThanOrEqual(500);
    expect(ids.every((id, i) => i === 0 || ids[i - 1] < id)).toBe(true);
  });
});

describe("lists", () => {
  it("[GMAIL-07] messages.list takes the intake query and lists newest first", async () => {
    // listRecent returns Gmail's order reversed, so its last two ids are Gmail's first two.
    const ids = await reader.listRecent(30);
    if (ids.length < 2) return;
    const [older, newer] = await Promise.all(ids.slice(-2).map((id) => reader.getRaw(id)));
    expect(BigInt(newer.internalDate) >= BigInt(older.internalDate)).toBe(true);
  });

  it("[GMAIL-08] the system labels SENT, DRAFT, SPAM and TRASH exist under those ids", async () => {
    const ids = new Set(await probe.labelIds());
    expect(["SENT", "DRAFT", "SPAM", "TRASH"].filter((id) => !ids.has(id))).toEqual([]);
  });
});

