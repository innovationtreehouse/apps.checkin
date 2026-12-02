/** Mail intake from Gmail's history: the checkpoint, the retry ledger, the expired-history sweep, the backlog and its alerts. */
import { KindedError } from "@checkin/component-kit";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { db } from "../../db";
import { MailMessageGone, type MailboxReader, type MailMessage } from "../../contract";
import { MAIL_TIME_BUDGET_MS, readMailbox } from "../../services/mailIntake";
import { fileStore } from "../../runtime";
import { describeDb } from "../helpers/db";
import { HistoryMailbox } from "../helpers/mailHistory";
import { toRaw } from "../helpers/mime";
import { ALICE, clearAll, configure, failingOcr, TEST_ORG_ID } from "../helpers/setup";

const GOOGLE_PASS = "mx.google.com; dkim=pass header.i=@example.org; spf=pass; dmarc=pass header.from=example.org";
const ADDRESS = "receipts@example.org";
const b64 = (s: string) => Buffer.from(s).toString("base64url");

let messages: HistoryMailbox<MailMessage>;
let fetched: string[];
/** Raw copies left to store before the clock passes the run's budget; null for no limit. */
let capturesLeft: number | null;

const reader: MailboxReader = {
  address: ADDRESS,
  listRecent: async () => [...messages.keys()],
  history: async (startId, pageToken) => messages.history(startId, pageToken),
  currentHistoryId: async () => messages.currentHistoryId(),
  getRaw: async (id) => {
    fetched.push(id);
    const msg = messages.get(id);
    if (!msg) throw new MailMessageGone();
    return { raw: toRaw(msg), internalDate: msg.internalDate };
  },
};

/** A message from Alice holding one PDF. */
function send(id: string): void {
  messages.set(id, {
    id,
    internalDate: String(Date.now()),
    payload: {
      mimeType: "multipart/mixed",
      headers: [{ name: "Authentication-Results", value: GOOGLE_PASS }, { name: "From", value: "alice@example.org" }],
      parts: [{ mimeType: "application/pdf", filename: `${id}.pdf`, body: { data: b64(`%PDF-1.4 receipt ${id}`) } }],
    },
  });
}

/** Spends the next run's time budget once it has stored `n` raw copies, so those are kept and nothing after them starts. */
const budgetFor = (n: number) => {
  capturesLeft = n;
};

/** Moves the clock past the budget after the counted raw copy is stored, as a run that ran out of time there would see. */
function spendBudgetAfterCaptures(): void {
  const store = fileStore();
  const put = store.put;
  vi.spyOn(store, "put").mockImplementation(async (key, bytes, sha) => {
    await put(key, bytes, sha);
    if (key.startsWith("mail-raw/") && capturesLeft !== null && --capturesLeft === 0) {
      capturesLeft = null;
      vi.setSystemTime(Date.now() + MAIL_TIME_BUDGET_MS);
    }
  });
}

const checkpoint = () => db.receiptMailCheckpoint.findUniqueOrThrow({ where: { orgId_mailboxAddress: { orgId: TEST_ORG_ID, mailboxAddress: ADDRESS } } });
const alerts = () => db.receiptMailIntakeAlert.findMany({ orderBy: { id: "asc" } });

/** A first run on an empty mailbox, which leaves the checkpoint at the mailbox's position. */
async function started(): Promise<void> {
  expect(await readMailbox()).toMatchObject({ status: "ok", captured: 0 });
  fetched.length = 0;
}

beforeEach(async () => {
  await clearAll();
  vi.useFakeTimers({ toFake: ["Date"] });
  messages = new HistoryMailbox();
  fetched = [];
  capturesLeft = null;
  configure({ mailbox: reader, people: { submitterByEmail: async () => ALICE }, ocr: failingOcr("system") });
  spendBudgetAfterCaptures();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describeDb("mail intake from the history", () => {
  it("starts the checkpoint from a 30-day sweep on the first run, logging it and raising no alert", async () => {
    send("m1");
    const logged = vi.spyOn(console, "info").mockImplementation(() => {});
    expect(await readMailbox()).toMatchObject({ status: "ok", captured: 1, unread: 0 });
    expect(await checkpoint()).toMatchObject({ historyId: messages.currentHistoryId(), backlog: 0, backlogExact: true, priorBacklog: null });
    expect(logged).toHaveBeenCalledWith("[receipt] the mailbox's checkpoint was started from a 30-day sweep");
    expect(await alerts()).toEqual([]);
  });

  it("reads only the mail that arrived after the checkpoint", async () => {
    send("m1");
    await readMailbox();
    send("m2");
    messages.touch(3);
    fetched.length = 0;
    expect(await readMailbox()).toMatchObject({ status: "ok", captured: 1 });
    expect(fetched).toEqual(["m2"]);
    expect((await checkpoint()).historyId).toBe(messages.currentHistoryId());
  });

  it("drains a 400-message burst over several runs, each starting where the last stopped", async () => {
    await started();
    for (let i = 0; i < 400; i++) {
      send(`m${i}`);
      messages.touch();
    }
    const recordOf = (i: number) => String(1000 + 2 * i + 2);

    budgetFor(100);
    expect(await readMailbox()).toMatchObject({ status: "ok", captured: 100 });
    // Each stop leaves the checkpoint after the last record handled, before the first message not fetched.
    expect(await checkpoint()).toMatchObject({ historyId: recordOf(99), backlog: 300, backlogExact: true, priorBacklog: 0 });

    for (const id of ["late1", "late2", "late3"]) send(id);
    budgetFor(100);
    expect(await readMailbox()).toMatchObject({ captured: 100 });
    expect(await checkpoint()).toMatchObject({ historyId: recordOf(199), backlog: 203, priorBacklog: 300 });

    budgetFor(100);
    await readMailbox();
    budgetFor(100);
    await readMailbox();
    expect(await checkpoint()).toMatchObject({ historyId: recordOf(399), backlog: 3 });

    budgetFor(3);
    expect(await readMailbox()).toMatchObject({ captured: 3 });
    expect(await checkpoint()).toMatchObject({ historyId: messages.currentHistoryId(), backlog: 0 });
    expect(await db.receiptMailMessage.count()).toBe(403);
    expect(new Set(fetched).size).toBe(403);
    // 0 → 300 → 203 grew once, not twice in a row.
    expect(await alerts()).toEqual([]);
  });

  it("resumes exactly where a time-budget stop left off", async () => {
    await started();
    for (const id of ["m1", "m2", "m3", "m4", "m5"]) send(id);
    budgetFor(2);
    expect(await readMailbox()).toMatchObject({ captured: 2, unread: 5 });
    expect(fetched).toEqual(["m1", "m2"]);

    fetched.length = 0;
    capturesLeft = null;
    expect(await readMailbox()).toMatchObject({ captured: 3 });
    expect(fetched).toEqual(["m3", "m4", "m5"]);
    expect(await db.receiptMailMessage.count()).toBe(5);
  });

  it("counts mail moved out of Spam or Trash as arriving", async () => {
    await started();
    send("spam");
    // Only the move out of Spam brings it in: its arrival was in Spam.
    messages.records.pop();
    messages.write(["spam"]);
    expect(await readMailbox()).toMatchObject({ captured: 1 });
    expect(fetched).toEqual(["spam"]);
  });

  it("never takes in a message twice, though the history brings it in again", async () => {
    await started();
    send("m1");
    messages.write(["m1"]);
    expect(await readMailbox()).toMatchObject({ captured: 1 });
    messages.write(["m1"]);
    expect(await readMailbox()).toMatchObject({ captured: 0 });
    expect(fetched).toEqual(["m1"]);
    expect(await db.receiptMailMessage.count()).toBe(1);
  });

  it("puts nothing at risk, and alerts nothing, for a message deleted before the run fetched it", async () => {
    await started();
    send("deleted");
    send("m2");
    messages.delete("deleted");
    expect(await readMailbox()).toMatchObject({ status: "ok", captured: 1, failed: 0 });
    expect(await db.receiptMailAtRisk.count()).toBe(0);
    expect((await checkpoint()).historyId).toBe(messages.currentHistoryId());
  });

  it("lets a capture still in flight when the budget ends finish, then stops", async () => {
    await started();
    for (const id of ["m1", "m2", "m3"]) send(id);
    const { getRaw } = reader;
    vi.spyOn(reader, "getRaw").mockImplementationOnce(async (id) => {
      vi.setSystemTime(Date.now() + MAIL_TIME_BUDGET_MS + 1_000);
      return getRaw(id);
    });
    expect(await readMailbox()).toMatchObject({ status: "ok", captured: 1, failed: 0 });
    expect(await checkpoint()).toMatchObject({ backlog: 2 });
    expect(await db.receiptMailAtRisk.count()).toBe(0);
  });

  it("puts a message at risk, and keeps the checkpoint before it, when the token source fails with a settings error", async () => {
    await started();
    const before = await checkpoint();
    send("m1");
    vi.spyOn(reader, "getRaw").mockRejectedValueOnce(new KindedError("settings", "the refresher answered for another mailbox"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await readMailbox()).toMatchObject({ status: "ok", captured: 0, failed: 1 });
    expect(await db.receiptMailAtRisk.findMany()).toMatchObject([{ gmailMessageId: "m1" }]);
    // The record moves past only because its message now waits in the retry ledger.
    expect((await checkpoint()).historyId).not.toBe(before.historyId);
    expect(await readMailbox()).toMatchObject({ captured: 1 });
  });

  it("stops part way through a record on its budget, and takes the rest of that record next run", async () => {
    await started();
    send("a");
    send("b");
    messages.records.splice(-2);
    messages.write(["a", "b"]);
    const before = await checkpoint();
    budgetFor(1);
    expect(await readMailbox()).toMatchObject({ status: "ok", captured: 1 });
    expect(await checkpoint()).toMatchObject({ historyId: before.historyId, backlog: 1 });

    expect(await readMailbox()).toMatchObject({ status: "ok", captured: 1 });
    expect(fetched).toEqual(["a", "b"]);
  });

  it("still reads the history and counts its backlog when retries spend the budget", async () => {
    await started();
    send("risk1");
    send("risk2");
    messages.records.splice(-2);
    for (const id of ["risk1", "risk2"]) await db.receiptMailAtRisk.create({ data: { orgId: TEST_ORG_ID, gmailMessageId: id, receivedAt: new Date() } });
    send("m1");
    send("m2");
    budgetFor(1);
    expect(await readMailbox()).toMatchObject({ status: "ok", captured: 1 });
    expect(fetched).toEqual(["risk1"]);
    // risk2 waits in the retry ledger, m1 and m2 in the history.
    expect(await checkpoint()).toMatchObject({ backlog: 3, backlogExact: true });
  });

  it("keeps the checkpoint and fails the run when the history cannot be read", async () => {
    await started();
    const before = await checkpoint();
    send("m1");
    vi.spyOn(reader, "history").mockRejectedValue(new KindedError("connection", "Gmail request failed: 401"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await readMailbox()).toMatchObject({ status: "listing_failed", captured: 0 });
    expect(await checkpoint()).toMatchObject({ historyId: before.historyId, backlog: null, priorBacklog: 0 });
  });
});

describeDb("mail intake's expired-history fallback", () => {
  it("sweeps once, raises the alert with the checkpoint's age, then reads the history again", async () => {
    await started();
    const { updatedAt } = await checkpoint();
    vi.setSystemTime(Date.now() + 9 * 24 * 60 * 60_000);
    send("m1");
    messages.expire();
    const history = vi.spyOn(reader, "history");
    const listing = vi.spyOn(reader, "listRecent");

    expect(await readMailbox()).toMatchObject({ status: "ok", captured: 1 });
    expect(listing).toHaveBeenCalledOnce();
    expect(await checkpoint()).toMatchObject({ historyId: messages.currentHistoryId() });
    const [alert] = await alerts();
    expect(alert).toMatchObject({ orgId: TEST_ORG_ID, kind: "history_expired", dismissedAt: null, detail: { checkpointAgeMs: Date.now() - updatedAt.getTime() } });

    history.mockClear();
    send("m2");
    expect(await readMailbox()).toMatchObject({ captured: 1 });
    expect(history).toHaveBeenCalled();
    expect(listing).toHaveBeenCalledOnce();
    expect(await alerts()).toHaveLength(1);
  });

  it("leaves the checkpoint and raises nothing when the sweep's listing fails", async () => {
    await started();
    const before = await checkpoint();
    messages.touch();
    messages.expire();
    vi.spyOn(reader, "listRecent").mockRejectedValue(new KindedError("system", "Gmail request failed: 503"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await readMailbox()).toMatchObject({ status: "listing_failed" });
    expect((await checkpoint()).historyId).toBe(before.historyId);
    expect(await alerts()).toEqual([]);
  });
});

describeDb("mail intake retry ledger", () => {
  it("retries an at-risk message by fetching it, not by reading the history again", async () => {
    await started();
    send("m1");
    await db.receiptMailAtRisk.create({ data: { orgId: TEST_ORG_ID, gmailMessageId: "m1", receivedAt: new Date() } });
    expect(await readMailbox()).toMatchObject({ captured: 1 });
    expect(fetched).toEqual(["m1"]);
    expect(await db.receiptMailAtRisk.count()).toBe(0);
  });

  it("counts messages still waiting to be retried in the backlog", async () => {
    await started();
    for (const id of ["a", "b", "c"]) await db.receiptMailAtRisk.create({ data: { orgId: TEST_ORG_ID, gmailMessageId: id, receivedAt: new Date() } });
    vi.spyOn(reader, "getRaw").mockRejectedValue(new KindedError("system", "Gmail request failed: 503"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await readMailbox()).toMatchObject({ status: "ok", failed: 3, unread: 3 });
    expect(await checkpoint()).toMatchObject({ backlog: 3, backlogExact: true });
  });

  it("stops retrying a message Gmail no longer has once it has been alerted", async () => {
    await started();
    await db.receiptMailAtRisk.create({ data: { orgId: TEST_ORG_ID, gmailMessageId: "gone", receivedAt: null, alertedAt: new Date() } });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await readMailbox();
    expect(await db.receiptMailAtRisk.count()).toBe(0);
  });

  it("stops retrying a message older than the window once it has been alerted", async () => {
    await started();
    await db.receiptMailAtRisk.create({ data: { orgId: TEST_ORG_ID, gmailMessageId: "old", receivedAt: new Date(Date.now() - 31 * 24 * 60 * 60_000), alertedAt: new Date() } });
    await readMailbox();
    expect(fetched).toEqual([]);
    expect(await db.receiptMailAtRisk.count()).toBe(0);
  });
});

describeDb("mail intake backlog alert", () => {
  /** A checkpoint at the mailbox's position whose last two runs left these backlogs. */
  const leftBy = (priorBacklog: number | null, backlog: number | null) =>
    db.receiptMailCheckpoint.create({
      data: { orgId: TEST_ORG_ID, mailboxAddress: ADDRESS, historyId: messages.currentHistoryId(), updatedAt: new Date(), backlog, priorBacklog, backlogExact: true },
    });
  /** `n` new messages, and a run that fetches only the oldest waiting. */
  const runLeaving = async (n: number) => {
    for (let i = 0; i < n; i++) send(`n${messages.size}`);
    budgetFor(1);
    await readMailbox();
  };

  it("raises the alert when the backlog grew on two runs in a row: 50 → 80 → 120", async () => {
    await leftBy(50, 80);
    await runLeaving(121);
    expect(await alerts()).toMatchObject([{ kind: "backlog_growing", dismissedAt: null, detail: { backlog: 120, priorBacklog: 80, backlogExact: true } }]);
    expect(await checkpoint()).toMatchObject({ backlog: 120, priorBacklog: 80 });
  });

  it("carries the streak across a run that could not read the history: 50 → (failed) → 80 → 120", async () => {
    await leftBy(null, 50);
    const history = vi.spyOn(reader, "history").mockRejectedValueOnce(new KindedError("system", "Gmail request failed: 503"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    await readMailbox();
    expect(await checkpoint()).toMatchObject({ backlog: null, priorBacklog: 50 });
    history.mockRestore();

    await runLeaving(81);
    expect(await checkpoint()).toMatchObject({ backlog: 80, priorBacklog: 50 });
    expect(await alerts()).toEqual([]);
    await runLeaving(41);
    expect(await alerts()).toMatchObject([{ kind: "backlog_growing", detail: { backlog: 120, priorBacklog: 80 } }]);
  });

  it("raises nothing when the backlog grew once and then fell: 0 → 300 → 203", async () => {
    await leftBy(0, 300);
    await runLeaving(204);
    expect(await alerts()).toEqual([]);
  });

  it("refreshes the one undismissed alert on a repeat, and raises a new one once it is dismissed", async () => {
    await leftBy(50, 80);
    await runLeaving(121);
    const [first] = await alerts();
    vi.setSystemTime(Date.now() + 60_000);
    await runLeaving(31);
    const [again, ...none] = await alerts();
    expect(none).toEqual([]);
    expect(again).toMatchObject({ id: first.id, raisedAt: first.raisedAt, detail: { backlog: 150, priorBacklog: 120 } });
    expect(again.lastSeenAt.getTime()).toBeGreaterThan(first.lastSeenAt.getTime());

    await db.receiptMailIntakeAlert.update({ where: { id: first.id }, data: { dismissedAt: new Date() } });
    await runLeaving(30);
    expect(await alerts()).toHaveLength(2);
  });
});
