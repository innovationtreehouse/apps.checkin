/** Mail runs cut short or overtaken part way: no file is lost, taken in twice, or left in the store with no row. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MailMessageGone, type MailboxReader, type MailMessage } from "../../contract";
import { db, getPrisma } from "../../db";
import { DeadlineError } from "../../lib/deadline";
import { createMemoryFileStore, sha256Hex } from "../../lib/fileStorage";
import { MAIL_TIME_BUDGET_MS, mailRunState } from "../../services/mailIntake";
import { describeDb, placeIn } from "../helpers/db";
import { HistoryMailbox } from "../helpers/mailHistory";
import { runMail } from "../helpers/mailRun";
import { toRaw } from "../helpers/mime";
import { ALICE, clearAll, configure, manualDetails, okOcr, stateOf, storeFile, TEST_ORG_ID, textFile, uploadRead } from "../helpers/setup";

const GOOGLE_PASS = "mx.google.com; dkim=pass header.i=@example.org; spf=pass; dmarc=pass header.from=example.org";
const ADDRESS = "receipts@example.org";
const STRANGER = "stranger@example.org";
const pdf = (id: string) => Buffer.from(`%PDF-1.4 receipt ${id}`);

let messages: HistoryMailbox<MailMessage>;
let store: ReturnType<typeof createMemoryFileStore>;

const reader = (over: Partial<MailboxReader> = {}): MailboxReader => ({
  address: ADDRESS,
  listRecent: async () => [...messages.keys()],
  history: async (startId, pageToken) => messages.history(startId, pageToken),
  currentHistoryId: async () => messages.currentHistoryId(),
  getRaw: async (id) => {
    const msg = messages.get(id);
    if (!msg) throw new MailMessageGone();
    return { raw: toRaw(msg), internalDate: msg.internalDate };
  },
  ...over,
});

/** A message holding one PDF. */
function send(id: string, from = "alice@example.org"): void {
  messages.set(id, {
    id,
    internalDate: String(Date.now()),
    payload: {
      mimeType: "multipart/mixed",
      headers: [{ name: "Authentication-Results", value: GOOGLE_PASS }, { name: "From", value: from }],
      parts: [{ mimeType: "application/pdf", filename: `${id}.pdf`, body: { data: pdf(id).toString("base64url") } }],
    },
  });
}

function bind(mailbox: MailboxReader = reader(), put = store.put): void {
  configure({
    mailbox,
    ocr: okOcr(),
    fileStore: { ...store, put },
    people: { submitterByEmail: async (address) => (address === "alice@example.org" ? ALICE : null) },
  });
}

const checkpoint = () => db.receiptMailCheckpoint.findUniqueOrThrow({ where: { orgId_mailboxAddress: { orgId: TEST_ORG_ID, mailboxAddress: ADDRESS } } });
const heldKeys = () => [...store.objects.keys()].filter((key) => key.startsWith("mail-items/"));
const capturedIds = async () => (await db.receiptMailMessage.findMany({ select: { gmailMessageId: true } })).map((m) => m.gmailMessageId).sort();

/** A first run on an empty mailbox, which leaves the checkpoint at the mailbox's position. */
async function started(): Promise<void> {
  expect(await runMail()).toMatchObject({ status: "ok", captured: 0 });
}

beforeEach(async () => {
  await clearAll();
  messages = new HistoryMailbox();
  store = createMemoryFileStore();
  bind();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describeDb("a mail run that fails", () => {
  it("still reads the receipts already queued, frees the lease, and is recorded as crashed", async () => {
    const queued = await uploadRead(textFile(), "text/plain", { details: manualDetails() });
    await placeIn({ id: queued.id }, "ocr_queued", { ocrQueuedAt: new Date() });
    vi.spyOn(getPrisma().receiptMailItem, "count").mockRejectedValueOnce(new Error("database down"));

    await expect(runMail()).rejects.toThrow("database down");
    expect(await stateOf(queued.id)).toBe("submitter_review");
    expect(await mailRunState()).toMatchObject({ running: false, lastRun: { status: "crashed" } });
  });

  it("takes a held file back out of the store when its row cannot be written, and holds it on the next run", async () => {
    send("m1", STRANGER);
    vi.spyOn(getPrisma().receiptMailItem, "create").mockImplementationOnce(() => {
      throw new Error("database down");
    });
    expect(await runMail()).toMatchObject({ held: 0, failed: 1 });
    expect(heldKeys()).toEqual([]);

    expect(await runMail()).toMatchObject({ held: 1, failed: 0 });
    const item = await db.receiptMailItem.findFirstOrThrow();
    expect(heldKeys()).toEqual([item.fileKey]);
  });

  it("one deferred file that cannot be read stays deferred, and the next one still becomes a receipt", async () => {
    const defer = async (id: string, ageMs: number) =>
      db.receiptMailItem.create({
        data: {
          orgId: TEST_ORG_ID,
          gmailMessageId: id,
          attachmentHash: sha256Hex(pdf(id)),
          receivedAt: new Date(Date.now() - ageMs),
          senderAddress: "alice@example.org",
          status: "deferred",
          fileKey: await storeFile(pdf(id)),
          mimeType: "application/pdf",
        },
      });
    const first = await defer("old1", 120_000);
    const second = await defer("old2", 60_000);
    configure({
      mailbox: reader(),
      ocr: okOcr(),
      people: { submitterByEmail: async () => ALICE },
      fileStore: { ...store, get: async (key) => (key === first.fileKey ? Promise.reject(new Error("store down")) : store.get(key)) },
    });

    expect(await runMail()).toMatchObject({ receipts: 1, failed: 1 });
    expect(await db.receiptMailItem.findUniqueOrThrow({ where: { id: first.id } })).toMatchObject({ status: "deferred", receiptId: null, fileKey: first.fileKey });
    expect(await db.receiptMailItem.findUniqueOrThrow({ where: { id: second.id } })).toMatchObject({ status: "assigned", receiptId: expect.any(String) });
  });
});

describeDb("a mail run overtaken by another", () => {
  it("skips a file the other run held first, and removes only its own copy", async () => {
    send("m1", STRANGER);
    const theirs = await storeFile(pdf("m1"));
    bind(reader(), async (key, bytes, sha) => {
      await store.put(key, bytes, sha);
      if (!key.startsWith("mail-items/")) return;
      await db.receiptMailItem.create({
        data: { orgId: TEST_ORG_ID, gmailMessageId: "m1", attachmentHash: sha, receivedAt: new Date(), senderAddress: STRANGER, status: "held", heldAt: new Date(), fileKey: theirs, mimeType: "application/pdf" },
      });
    });
    expect(await runMail()).toMatchObject({ held: 0, skipped: 1, failed: 0 });
    expect(await db.receiptMailItem.findMany({ select: { fileKey: true } })).toEqual([{ fileKey: theirs }]);
    expect(heldKeys()).toEqual([theirs]);
  });

  it("stops reading once the other run has moved the checkpoint, and leaves it where that run put it", async () => {
    await started();
    send("m1");
    send("m2");
    const theirs = String(BigInt(messages.currentHistoryId()) + 5n);
    bind(
      reader({
        history: async (startId, pageToken) => {
          await db.receiptMailCheckpoint.updateMany({ data: { historyId: theirs } });
          return messages.history(startId, pageToken);
        },
      }),
    );
    await runMail();
    expect((await checkpoint()).historyId).toBe(theirs);
    expect(await capturedIds()).toEqual(["m1"]);
  });
});

describeDb("reading the history in parts", () => {
  it("reads every page, and moves the checkpoint to the end", async () => {
    await started();
    messages.pageSize = 2;
    for (const id of ["m1", "m2", "m3", "m4", "m5"]) send(id);
    expect(await runMail()).toMatchObject({ status: "ok", captured: 5 });
    expect((await checkpoint()).historyId).toBe(messages.currentHistoryId());
  });

  it("a fetch that times out keeps the place before that message, and the next run takes the rest", async () => {
    await started();
    send("m1");
    const afterFirst = messages.currentHistoryId();
    send("m2");
    send("m3");
    const { getRaw } = reader();
    bind(reader({ getRaw: async (id) => (id === "m2" ? Promise.reject(new DeadlineError("the mailbox")) : getRaw(id)) }));
    expect(await runMail()).toMatchObject({ status: "listing_failed", captured: 1, failed: 1 });
    expect((await checkpoint()).historyId).toBe(afterFirst);
    expect(await db.receiptMailAtRisk.findMany({ select: { gmailMessageId: true } })).toEqual([{ gmailMessageId: "m2" }]);

    bind();
    expect(await runMail()).toMatchObject({ status: "ok", captured: 2 });
    expect(await capturedIds()).toEqual(["m1", "m2", "m3"]);
    expect((await checkpoint()).historyId).toBe(messages.currentHistoryId());
  });

  it("a backlog count that stops short is stored as a minimum, not an exact number", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await started();
    messages.pageSize = 1;
    for (const id of ["m1", "m2", "m3"]) send(id);
    // The run's time is spent once m1 is stored, and the page holding m3 cannot be read.
    bind(
      reader({ history: async (startId, pageToken) => (pageToken === "2" ? Promise.reject(new Error("mailbox down")) : messages.history(startId, pageToken)) }),
      async (key, bytes, sha) => {
        await store.put(key, bytes, sha);
        if (key.startsWith("mail-raw/")) vi.setSystemTime(Date.now() + MAIL_TIME_BUDGET_MS);
      },
    );
    expect(await runMail()).toMatchObject({ status: "ok", captured: 1 });
    expect(await checkpoint()).toMatchObject({ backlog: 1, backlogExact: false });
  });
});
