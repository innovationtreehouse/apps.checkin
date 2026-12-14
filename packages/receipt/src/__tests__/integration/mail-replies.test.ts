import { createHash } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
import { db, getPrisma } from "../../db";
import type { MailAcknowledgement, MailboxReader, MailMessage, MailPart, ReceiptConfig } from "../../contract";
import { MailMessageGone, noticeMessageId } from "../../contract";
import { MAIL_CAP, MAIL_HELD_CEILING, readMailbox } from "../../services/mailIntake";
import { mailQueueService } from "../../services/mailQueueService";
import { replyKey, sendMailReplies } from "../../services/mailReplies";
import { describeDb } from "../helpers/db";
import { HistoryMailbox } from "../helpers/mailHistory";
import { toRaw } from "../helpers/mime";
import { DAY_MS } from "../../lib/limits";
import { rawMailRetentionDays } from "../../runtime";
import { actAs, ALICE, BOB, clearAll, configure, FINANCE, okOcr, TEST_ORG_ID } from "../helpers/setup";

const GOOGLE_PASS = "mx.google.com; dkim=pass header.i=@example.org; spf=pass; dmarc=pass header.from=example.org";
const GOOGLE_FAIL = "mx.google.com; dkim=fail; spf=fail; dmarc=fail header.from=example.org";
const PEOPLE: Record<string, typeof ALICE> = { "alice@example.org": ALICE, "bob@example.org": BOB };
const CONTACTS: Record<number, { email: string; name: string }> = {
  [ALICE.id]: { email: "alice@example.org", name: "Alice Adams" },
  [BOB.id]: { email: "bob@example.org", name: "Bob Baker" },
};

let messages: HistoryMailbox<MailMessage>;
/** Every hand-over to the host's outbox, including those that failed. */
let sent: MailAcknowledgement[];
let keys: string[];
let failSends: boolean;

const reader: MailboxReader = {
  address: "receipts@example.org",
  listRecent: async () => [...messages.keys()],
  history: async (startId, pageToken) => messages.history(startId, pageToken),
  currentHistoryId: async () => messages.currentHistoryId(),
  getRaw: async (id) => {
    const msg = messages.get(id);
    if (!msg) throw new MailMessageGone();
    return { raw: toRaw(msg), internalDate: msg.internalDate };
  },
};

/** A message holding one PDF; `headers` adds to Google's verdict and the From. */
function send(id: string, { from = "alice@example.org", auth = GOOGLE_PASS, headers = [] as { name: string; value: string }[] } = {}): void {
  const data = Buffer.from(`%PDF-1.4 receipt ${id} ${Date.now()}`).toString("base64url");
  messages.set(id, {
    id,
    internalDate: String(Date.now()),
    payload: {
      mimeType: "multipart/mixed",
      headers: [{ name: "Authentication-Results", value: auth }, { name: "From", value: from }, ...headers],
      parts: [{ mimeType: "application/pdf", filename: `${id}.pdf`, body: { data, size: 40 } }],
    },
  });
}

const b64 = (text: string) => Buffer.from(text).toString("base64url");
const pdf = (name: string): MailPart => ({ mimeType: "application/pdf", filename: `${name}.pdf`, body: { data: b64(`%PDF-1.4 ${name} ${Date.now()}`), size: 30 } });
const GOOD_PDF = (): MailPart => ({ mimeType: "application/pdf", filename: "good.pdf", body: { data: b64(`%PDF-1.4 good ${Date.now()}`), size: 30 } });
const NO_RECEIPT = { file: "your email", reason: "no_receipt" };
const NO_AMOUNT = { file: "your email", reason: "no_amount" };
/** Over the body size floor, with no amount in it. */
const LONG_NOTE = "Hi, here are the notes from Tuesday's build session. We finished the frame and need more screws next week.";

/** A message holding the given parts. */
function mailWith(id: string, parts: MailPart[], { from = "alice@example.org", auth = GOOGLE_PASS, headers = [] as { name: string; value: string }[] } = {}): void {
  messages.set(id, {
    id,
    internalDate: String(Date.now()),
    payload: { mimeType: "multipart/mixed", headers: [{ name: "Authentication-Results", value: auth }, { name: "From", value: from }, ...headers], parts },
  });
}

beforeEach(async () => {
  await clearAll();
  messages = new HistoryMailbox();
  sent = [];
  keys = [];
  failSends = false;
  setup();
});

/** Ages a message's stored copy past retention, as if no pass finished it in time. */
async function expireCopy(gmailMessageId: string): Promise<void> {
  await db.receiptMailMessage.updateMany({ where: { gmailMessageId }, data: { capturedAt: new Date(Date.now() - (rawMailRetentionDays() + 1) * DAY_MS) } });
}

async function fillToCeiling(): Promise<void> {
  await db.receiptMailItem.createMany({
    data: Array.from({ length: MAIL_HELD_CEILING }, (_, i) => ({
      orgId: TEST_ORG_ID, gmailMessageId: `old${i}`, attachmentHash: `h${i}`, receivedAt: new Date(), senderAddress: "x@example.org", status: "held", mimeType: "application/pdf", fileKey: `mail-items/old${i}`, dmarcVerdict: "pass",
    })),
  });
}

function setup(overrides: Partial<ReceiptConfig> = {}): void {
  configure({
    ocr: okOcr(),
    mailbox: reader,
    people: { submitterByEmail: async (address) => PEOPLE[address] ?? null },
    households: { householdOf: async () => [] },
    replies: {
      contactOf: async (id) => CONTACTS[id] ?? null,
      post: async (ack, key) => {
        sent.push(ack);
        keys.push(key);
        if (failSends) throw new Error("outbox down");
      },
    },
    ...overrides,
  });
}

describeDb("mailed receipt acknowledgements", () => {
  it("acknowledges a member's own receipt once, to them, across reruns", async () => {
    send("m1");
    expect(await readMailbox()).toMatchObject({ receipts: 1, replied: 1 });
    await readMailbox();
    const [receipt] = await db.receipt.findMany();
    expect(sent).toEqual([
      expect.objectContaining({ to: "alice@example.org", mine: true, creditedName: "Alice Adams", senderAddress: "alice@example.org", receiptIds: [receipt.id], unprocessed: false }),
    ]);
    expect(await db.receiptMailReply.count()).toBe(1);
  });

  it("sends nothing for held mail until finance assigns it, then tells the sender and the credited person apart", async () => {
    send("m1", { from: "helper@example.org" });
    await readMailbox();
    expect(sent).toEqual([]);

    actAs(FINANCE);
    const [item] = await db.receiptMailItem.findMany();
    await mailQueueService.assign(item.id, { email: "bob@example.org" });
    await readMailbox();
    expect(sent).toEqual([
      expect.objectContaining({ to: "helper@example.org", mine: false, creditedName: null }),
      expect.objectContaining({ to: "bob@example.org", mine: true, creditedName: "Bob Baker", senderAddress: "helper@example.org" }),
    ]);
  });

  it("tells no credited person while a file of the message is held, then each once, listing their receipts", async () => {
    mailWith("m1", [pdf("a"), pdf("b"), pdf("c")], { from: "helper@example.org" });
    await readMailbox();
    actAs(FINANCE);
    const [a, b, c] = await db.receiptMailItem.findMany({ orderBy: { id: "asc" } });
    await mailQueueService.assign(a.id, { email: "bob@example.org" });
    await mailQueueService.assign(b.id, { email: "alice@example.org" });
    await sendMailReplies();
    expect(sent).toEqual([]);

    await mailQueueService.assign(c.id, { email: "bob@example.org" });
    await sendMailReplies();
    await sendMailReplies();
    const receiptOf = async (id: number) => (await db.receiptMailItem.findUniqueOrThrow({ where: { id } })).receiptId;
    expect(sent).toEqual([
      expect.objectContaining({ to: "helper@example.org", mine: false, creditedName: null }),
      expect.objectContaining({ to: "bob@example.org", mine: true, creditedName: "Bob Baker", receiptIds: [await receiptOf(a.id), await receiptOf(c.id)] }),
      expect.objectContaining({ to: "alice@example.org", mine: true, creditedName: "Alice Adams", receiptIds: [await receiptOf(b.id)] }),
    ]);
  });

  it("gives a sender who is credited one email naming every receipt from the message", async () => {
    mailWith("m1", [pdf("a"), pdf("b")]);
    await readMailbox();
    await readMailbox();
    const receipts = await db.receiptMailItem.findMany({ orderBy: { id: "asc" }, select: { receiptId: true } });
    expect(sent).toEqual([expect.objectContaining({ to: "alice@example.org", mine: true, receiptIds: receipts.map((r) => r.receiptId) })]);
  });

  it("hands over again only the credited person whose copy failed", async () => {
    mailWith("m1", [pdf("a"), pdf("b")], { from: "helper@example.org" });
    await readMailbox();
    actAs(FINANCE);
    const [a, b] = await db.receiptMailItem.findMany({ orderBy: { id: "asc" } });
    await mailQueueService.assign(a.id, { email: "alice@example.org" });
    await mailQueueService.assign(b.id, { email: "bob@example.org" });
    let bobFails = true;
    configure({
      replies: {
        contactOf: async (id) => CONTACTS[id] ?? null,
        post: async (ack, key) => {
          sent.push(ack);
          keys.push(key);
          if (ack.to === "bob@example.org" && bobFails) throw new Error("outbox down");
        },
      },
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await sendMailReplies()).toEqual({ sent: 2, failed: 1 });
    bobFails = false;
    expect(await sendMailReplies()).toEqual({ sent: 1, failed: 0 });
    await sendMailReplies();
    expect(sent.map((x) => x.to)).toEqual(["helper@example.org", "alice@example.org", "bob@example.org", "bob@example.org"]);
    expect(keys.slice(2)).toEqual([replyKey(`m1.credited.${BOB.id}`), replyKey(`m1.credited.${BOB.id}`)]);
    expect(await db.receiptMailReply.findFirstOrThrow()).toMatchObject({ creditedSentTo: [ALICE.id, BOB.id], doneAt: expect.any(Date) });
  });

  it("never mails a sender whose DMARC failed, but still tells the credited person", async () => {
    send("m1", { from: "alice@example.org", auth: GOOGLE_FAIL });
    await readMailbox();
    actAs(FINANCE);
    const [item] = await db.receiptMailItem.findMany();
    await mailQueueService.assign(item.id, { email: "bob@example.org" });
    await sendMailReplies();
    expect(sent.map((a) => a.to)).toEqual(["bob@example.org"]);
  });

  it("tells the person a forged From names, once finance credits the receipt to them", async () => {
    send("m1", { from: "alice@example.org", auth: GOOGLE_FAIL });
    await readMailbox();
    actAs(FINANCE);
    const [item] = await db.receiptMailItem.findMany();
    await mailQueueService.assign(item.id, { email: "alice@example.org" });
    await sendMailReplies();
    expect(sent).toEqual([expect.objectContaining({ to: "alice@example.org", mine: true, creditedName: "Alice Adams", senderAddress: "alice@example.org" })]);
  });

  it("leaves a row whose preparation throws owed, and goes on with the batch", async () => {
    send("m1");
    send("m2", { from: "bob@example.org" });
    configure({ ocr: okOcr(), mailbox: reader, people: { submitterByEmail: async (a) => PEOPLE[a] ?? null } });
    await readMailbox();
    let throwOnce = true;
    configure({
      replies: {
        contactOf: async (id) => {
          if (id === ALICE.id && throwOnce) {
            throwOnce = false;
            throw new Error("database down");
          }
          return CONTACTS[id] ?? null;
        },
        post: async (ack) => void sent.push(ack),
      },
    });
    expect(await sendMailReplies()).toEqual({ sent: 1, failed: 1 });
    expect(sent.map((a) => a.to)).toEqual(["bob@example.org"]);
    const alice = await db.receiptMailReply.findUniqueOrThrow({ where: { gmailMessageId: "m1" } });
    expect(alice).toMatchObject({ claimedAt: null, doneAt: null });
    await sendMailReplies();
    expect(sent.map((a) => a.to)).toEqual(["bob@example.org", "alice@example.org"]);
  });

  it("gives an automated message no sender copy, and still tells the credited person", async () => {
    send("m1", { headers: [{ name: "Auto-Submitted", value: "auto-replied" }] });
    send("m2", { from: "helper@example.org", headers: [{ name: "Precedence", value: "bulk" }] });
    await readMailbox();
    actAs(FINANCE);
    const held = await db.receiptMailItem.findFirstOrThrow({ where: { gmailMessageId: "m2" } });
    await mailQueueService.assign(held.id, { email: "bob@example.org" });
    await sendMailReplies();
    expect(sent).toEqual([
      expect.objectContaining({ to: "alice@example.org", mine: true, creditedName: "Alice Adams" }),
      expect.objectContaining({ to: "bob@example.org", mine: true, senderAddress: "helper@example.org" }),
    ]);
    expect(await db.receiptMailReply.findMany({ select: { replyToSender: true, doneAt: true } })).toEqual([
      { replyToSender: false, doneAt: expect.any(Date) },
      { replyToSender: false, doneAt: expect.any(Date) },
    ]);
  });

  it("sends nothing for a message whose file never becomes a receipt", async () => {
    send("m1", { from: "stranger@example.org" });
    await readMailbox();
    actAs(FINANCE);
    const [item] = await db.receiptMailItem.findMany();
    await mailQueueService.discard(item.id, { reason: "not a receipt" });
    await sendMailReplies();
    expect(sent).toEqual([]);
    expect(await db.receiptMailReply.findFirstOrThrow()).toMatchObject({ doneAt: expect.any(Date) });
  });

  it("keeps a reply owed while another file of the message is still held", async () => {
    const data = (s: string) => Buffer.from(`%PDF-1.4 ${s} ${Date.now()}`).toString("base64url");
    messages.set("m1", {
      id: "m1",
      internalDate: String(Date.now()),
      payload: {
        mimeType: "multipart/mixed",
        headers: [{ name: "Authentication-Results", value: GOOGLE_PASS }, { name: "From", value: "stranger@example.org" }],
        parts: ["a", "b"].map((n) => ({ mimeType: "application/pdf", filename: `${n}.pdf`, body: { data: data(n), size: 40 } })),
      },
    });
    await readMailbox();
    actAs(FINANCE);
    const [first, second] = await db.receiptMailItem.findMany({ orderBy: { id: "asc" } });
    await mailQueueService.discard(first.id, { reason: "logo" });
    expect(await db.receiptMailReply.findFirstOrThrow()).toMatchObject({ doneAt: null });
    await mailQueueService.assign(second.id, { email: "bob@example.org" });
    await sendMailReplies();
    expect(sent.map((a) => a.to)).toEqual(["stranger@example.org", "bob@example.org"]);
  });

  it("tells a verified sender why a file was refused, once across reruns, with no receipt", async () => {
    mailWith("m1", [{ mimeType: "application/pdf", filename: "x.pdf", body: { data: b64("not a pdf"), size: 9 } }]);
    expect(await readMailbox()).toMatchObject({ rejected: 1, replied: 1 });
    await readMailbox();
    await sendMailReplies();
    expect(sent).toEqual([
      expect.objectContaining({ to: "alice@example.org", receiptIds: [], refused: [{ file: "x.pdf", reason: "wrong_type" }] }),
    ]);
    expect(await db.receiptMailReply.findFirstOrThrow()).toMatchObject({ refusalSentAt: expect.any(Date), doneAt: expect.any(Date) });
  });

  it("names each kind of refusal: too large, unaccepted type, empty, forwarded", async () => {
    mailWith("m1", [
      { mimeType: "application/pdf", filename: "big.pdf", body: { attachmentId: "a", size: 11 * 1024 * 1024 } },
      { mimeType: "application/msword", filename: "r.doc", body: { attachmentId: "b", size: 100 } },
      { mimeType: "application/pdf", filename: "empty.pdf", body: { data: "", size: 0 } },
      { mimeType: "message/rfc822", filename: "fwd.eml", body: { attachmentId: "c", size: 100 } },
    ]);
    await readMailbox();
    expect(sent).toHaveLength(1);
    expect(sent[0].refused).toEqual(
      expect.arrayContaining([
        { file: "big.pdf", reason: "too_large" },
        { file: "r.doc", reason: "wrong_type" },
        { file: "empty.pdf", reason: "empty" },
        { file: "fwd.eml", reason: "forwarded" },
      ]),
    );
  });

  it("does not treat what a mail client attaches on its own as a refused file", async () => {
    mailWith("m1", [
      { mimeType: "application/pkcs7-signature", filename: "smime.p7s", body: { attachmentId: "a", size: 100 } },
      { mimeType: "text/calendar", filename: "invite.ics", body: { attachmentId: "b", size: 100 } },
      { mimeType: "text/vcard", filename: "me.vcf", body: { attachmentId: "c", size: 100 } },
      { mimeType: "application/ms-tnef", filename: "winmail.dat", body: { attachmentId: "d", size: 100 } },
    ]);
    await readMailbox();
    expect(sent.map((a) => a.refused)).toEqual([[NO_RECEIPT]]);
  });

  it("tells a verified sender once that a message held no receipt: no file, a short text, only a tiny inline image", async () => {
    const inline = [{ name: "Content-Disposition", value: "inline" }];
    mailWith("m1", [
      { mimeType: "text/plain", body: { data: b64("receipt for the lathe, total $5") } },
      { mimeType: "image/png", filename: "logo.png", headers: inline, body: { data: b64("logo"), size: 4 } },
    ]);
    expect(await readMailbox()).toMatchObject({ receipts: 0, held: 0, replied: 1 });
    await readMailbox();
    await sendMailReplies();
    expect(sent).toEqual([expect.objectContaining({ to: "alice@example.org", receiptIds: [], refused: [NO_RECEIPT] })]);
    expect(await db.receiptMailReply.findFirstOrThrow()).toMatchObject({ refusalSentAt: expect.any(Date), doneAt: expect.any(Date) });
  });

  it("tells a submitter once that a long text held no amount, and stores nothing", async () => {
    mailWith("m1", [{ mimeType: "text/plain", body: { data: b64(LONG_NOTE) } }]);
    expect(await readMailbox()).toMatchObject({ receipts: 0, held: 0, replied: 1 });
    await readMailbox();
    await sendMailReplies();
    expect(sent).toEqual([expect.objectContaining({ to: "alice@example.org", receiptIds: [], refused: [NO_AMOUNT] })]);
    expect(await db.receiptMailItem.count()).toBe(0);
  });

  it("tells an unknown sender nothing about a long text with no amount, which is held for finance", async () => {
    mailWith("m1", [{ mimeType: "text/plain", body: { data: b64(LONG_NOTE) } }], { from: "stranger@example.org" });
    expect(await readMailbox()).toMatchObject({ held: 1 });
    await sendMailReplies();
    expect(sent).toEqual([]);
  });

  it("tells nobody about a reply to its own notice, or a copy on which the receipt mailbox is only in Cc", async () => {
    const empty = [{ mimeType: "text/plain", body: { data: b64("thanks, see you Tuesday") } }];
    mailWith("cc", empty, { headers: [{ name: "To", value: "bob@example.org" }, { name: "Cc", value: "receipts@example.org" }] });
    mailWith("reply", empty, { headers: [{ name: "To", value: "receipts@example.org" }, { name: "In-Reply-To", value: noticeMessageId("a1.refusalSentAt", "receipts@example.org") }] });
    await readMailbox();
    await sendMailReplies();
    expect(sent).toEqual([]);
    expect(await db.receiptMailReply.count()).toBe(0);
    expect(await db.receiptMailItem.count()).toBe(0);
  });

  it("holds a submitter's long reply to its notice with no amount for finance, telling nobody, once", async () => {
    const reply = `Yes, that was a receipt, it was forty bucks for the lathe belts. ${LONG_NOTE}`;
    mailWith("reply", [{ mimeType: "text/plain", body: { data: b64(reply) } }], { headers: [{ name: "To", value: "receipts@example.org" }, { name: "In-Reply-To", value: noticeMessageId("a1.refusalSentAt", "receipts@example.org") }] });
    expect(await readMailbox()).toMatchObject({ held: 1 });
    await db.receiptMailAtRisk.create({ data: { orgId: TEST_ORG_ID, gmailMessageId: "reply", receivedAt: new Date() } });
    expect(await readMailbox()).toMatchObject({ held: 0 });
    await sendMailReplies();
    expect(sent).toEqual([]);
    expect(await db.receiptMailReply.count()).toBe(0);
    expect(await db.receiptMailItem.findMany({ select: { status: true, holdReason: true, fileBlob: true, refusal: true } })).toEqual([
      { status: "held", holdReason: "side_copy", fileBlob: null, refusal: [{ file: "your email", reason: "no_amount" }] },
    ]);
  });

  it("holds a submitter's long Cc-only copy with no amount for finance, telling nobody", async () => {
    mailWith("cc", [{ mimeType: "text/plain", body: { data: b64(LONG_NOTE) } }], { headers: [{ name: "To", value: "bob@example.org" }, { name: "Cc", value: "receipts@example.org" }] });
    await readMailbox();
    await sendMailReplies();
    expect(sent).toEqual([]);
    expect(await db.receiptMailItem.findFirstOrThrow()).toMatchObject({ status: "held", holdReason: "side_copy" });
  });

  it("drops a submitter's automated reply to its notice", async () => {
    mailWith("ooo", [{ mimeType: "text/plain", body: { data: b64(LONG_NOTE) } }], {
      headers: [{ name: "Auto-Submitted", value: "auto-replied" }, { name: "In-Reply-To", value: noticeMessageId("a1.refusalSentAt", "receipts@example.org") }],
    });
    await readMailbox();
    expect(sent).toEqual([]);
    expect(await db.receiptMailItem.count()).toBe(0);
    expect(await db.receipt.count()).toBe(0);
  });

  it("tells a sender who forwards a message with no receipt, though the forward keeps its In-Reply-To", async () => {
    mailWith("fwd", [{ mimeType: "text/plain", body: { data: b64("see below") } }], { headers: [{ name: "To", value: "receipts@example.org" }, { name: "In-Reply-To", value: "<a1@example.org>" }] });
    await readMailbox();
    await sendMailReplies();
    expect(sent).toEqual([expect.objectContaining({ to: "alice@example.org", refused: [NO_RECEIPT], noticeId: "fwd.refusalSentAt" })]);
  });

  it("still tells a sender who mailed an alias of the receipt mailbox that no receipt was found", async () => {
    mailWith("alias", [{ mimeType: "text/plain", body: { data: b64("hello") } }], { headers: [{ name: "To", value: "expenses@example.org" }, { name: "Cc", value: "bob@example.org" }] });
    await readMailbox();
    await sendMailReplies();
    expect(sent).toEqual([expect.objectContaining({ to: "alice@example.org", refused: [NO_RECEIPT] })]);
  });

  it("tells a forged, unknown or automatic sender nothing about a message with no receipt", async () => {
    const empty = [{ mimeType: "text/plain", body: { data: b64("hello") } }];
    mailWith("forged", empty, { auth: GOOGLE_FAIL });
    mailWith("unknown", empty, { from: "stranger@example.org" });
    mailWith("auto", empty, { headers: [{ name: "Auto-Submitted", value: "auto-replied" }] });
    await readMailbox();
    expect(sent).toEqual([]);
    expect(await db.receiptMailReply.count()).toBe(0);
  });

  it("tells a forged or unknown sender nothing about a refused file", async () => {
    const refused = [{ mimeType: "application/pdf", filename: "x.pdf", body: { data: b64("not a pdf"), size: 9 } }];
    mailWith("forged", refused, { auth: GOOGLE_FAIL });
    mailWith("unknown", refused, { from: "stranger@example.org" });
    mailWith("auto", refused, { headers: [{ name: "Auto-Submitted", value: "auto-replied" }] });
    await readMailbox();
    expect(sent).toEqual([]);
    expect(await db.receiptMailReply.count()).toBe(0);
  });

  it("never sends a stored refusal to a sender who may not be replied to", async () => {
    await db.receiptMailReply.create({
      data: { orgId: TEST_ORG_ID, gmailMessageId: "m1", senderAddress: "alice@example.org", receivedAt: new Date(), replyToSender: false, refusals: [{ file: "x.pdf", reason: "empty" }] },
    });
    await sendMailReplies();
    expect(sent).toEqual([]);
  });

  it("covers accepted and refused files in one reply", async () => {
    mailWith("m1", [
      { mimeType: "application/pdf", filename: "good.pdf", body: { data: b64(`%PDF-1.4 good ${Date.now()}`), size: 30 } },
      { mimeType: "application/msword", filename: "r.doc", body: { attachmentId: "b", size: 100 } },
    ]);
    await readMailbox();
    await readMailbox();
    const [receipt] = await db.receipt.findMany();
    expect(sent).toEqual([
      expect.objectContaining({ to: "alice@example.org", mine: true, receiptIds: [receipt.id], refused: [{ file: "r.doc", reason: "wrong_type" }] }),
    ]);
  });

  it("sends nothing while a file is deferred, then one reply naming its receipt and the refused file", async () => {
    setup({ limits: { mailUploadsPerPersonPerDay: 0 } });
    mailWith("m1", [
      GOOD_PDF(),
      { mimeType: "application/msword", filename: "r.doc", body: { attachmentId: "b", size: 100 } },
    ]);
    expect(await readMailbox()).toMatchObject({ overLimit: 1 });
    expect(sent).toEqual([]);

    setup();
    await readMailbox();
    await readMailbox();
    const [receipt] = await db.receipt.findMany();
    expect(sent).toEqual([expect.objectContaining({ to: "alice@example.org", receiptIds: [receipt.id], refused: [{ file: "r.doc", reason: "wrong_type" }] })]);
  });

  it("sends nothing while a file is held, then exactly one reply naming the receipt and the refused file", async () => {
    setup({ limits: { mailUploadsPerPersonPerDay: 0 } });
    mailWith("m1", [
      GOOD_PDF(),
      { mimeType: "application/msword", filename: "r.doc", body: { attachmentId: "b", size: 100 } },
    ]);
    await readMailbox();
    // As a retry does once the sender is no longer a submitter.
    await db.receiptMailItem.updateMany({ where: { status: "deferred" }, data: { status: "held", heldAt: new Date(), holdReason: "not_a_submitter" } });
    await readMailbox();
    expect(sent).toEqual([]);

    actAs(FINANCE);
    const item = await db.receiptMailItem.findFirstOrThrow({ where: { status: "held" } });
    await mailQueueService.assign(item.id, { email: "alice@example.org" });
    await sendMailReplies();
    await sendMailReplies();
    const [receipt] = await db.receipt.findMany();
    expect(sent).toEqual([
      expect.objectContaining({ to: "alice@example.org", mine: true, receiptIds: [receipt.id], refused: [{ file: "r.doc", reason: "wrong_type" }], noticeId: "m1.senderSentAt" }),
    ]);
    expect(await db.receiptMailReply.findFirstOrThrow()).toMatchObject({ senderSentAt: expect.any(Date), refusalSentAt: expect.any(Date), doneAt: expect.any(Date) });
  });

  it("tells the refused files once when a hand-over is abandoned at its deadline", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    setup({ limits: { mailUploadsPerPersonPerDay: 0 } });
    mailWith("m1", [
      GOOD_PDF(),
      { mimeType: "application/msword", filename: "r.doc", body: { attachmentId: "b", size: 100 } },
    ]);
    await readMailbox();
    setup({ replies: undefined });
    await readMailbox();

    // The outbox keeps the first hand-over under each key, as the host's does.
    const outbox = new Map<string, MailAcknowledgement>();
    let hang = true;
    setup({
      replies: {
        contactOf: async (id) => CONTACTS[id] ?? null,
        post: async (ack, key) => {
          if (!outbox.has(key)) outbox.set(key, ack);
          if (hang) return new Promise<void>(() => {});
        },
      },
    });
    expect(await sendMailReplies(Date.now() + 50)).toEqual({ sent: 0, failed: 1 });
    hang = false;
    expect(await sendMailReplies()).toEqual({ sent: 1, failed: 0 });
    await sendMailReplies();
    const [receipt] = await db.receipt.findMany();
    expect([...outbox.values()]).toEqual([expect.objectContaining({ receiptIds: [receipt.id], refused: [{ file: "r.doc", reason: "wrong_type" }] })]);
  });

  it("waits for a file put off by the cap, then names both receipts and the refused file in one reply", async () => {
    // m1's first file is the run's last receipt, so its second file is put off to the next run.
    setup({ limits: { mailUploadsPerPersonPerDay: MAIL_CAP * 2 } });
    for (let i = 0; i < MAIL_CAP - 1; i++) send(`a${i}`);
    mailWith("m1", [
      { mimeType: "application/pdf", filename: "first.pdf", body: { data: b64(`%PDF-1.4 first ${Date.now()}`), size: 30 } },
      { mimeType: "application/pdf", filename: "later.pdf", body: { data: b64(`%PDF-1.4 later ${Date.now()}`), size: 30 } },
      { mimeType: "application/msword", filename: "r.doc", body: { data: b64("PK"), size: 2 } },
    ]);
    await readMailbox();
    const ofM1 = () => sent.filter((a) => a.noticeId.startsWith("m1."));
    expect(ofM1()).toEqual([]);
    await readMailbox();
    await readMailbox();
    const receipts = await db.receiptMailItem.findMany({ where: { gmailMessageId: "m1", receiptId: { not: null } }, orderBy: { id: "asc" }, select: { receiptId: true } });
    expect(receipts).toHaveLength(2);
    expect(ofM1()).toEqual([
      expect.objectContaining({ to: "alice@example.org", receiptIds: receipts.map((r) => r.receiptId), refused: [{ file: "r.doc", reason: "wrong_type" }] }),
    ]);
  });

  it("names the receipt and says attachments weren't processed when the copy expires with a file unread", async () => {
    setup({ limits: { mailUploadsPerPersonPerDay: MAIL_CAP * 2 } });
    for (let i = 0; i < MAIL_CAP - 1; i++) send(`a${i}`);
    mailWith("m1", [pdf("first"), pdf("later")]);
    await readMailbox();
    const ofM1 = () => sent.filter((a) => a.noticeId.startsWith("m1."));
    expect(ofM1()).toEqual([]);

    await expireCopy("m1");
    await sendMailReplies();
    await sendMailReplies();
    const { receiptId } = await db.receiptMailItem.findFirstOrThrow({ where: { gmailMessageId: "m1" } });
    expect(ofM1()).toEqual([expect.objectContaining({ to: "alice@example.org", mine: true, receiptIds: [receiptId], refused: [], unprocessed: true })]);
  });

  it("tells a sender whose message expired with nothing read only that, and what was refused", async () => {
    setup({ limits: { mailUploadsPerPersonPerDay: MAIL_CAP * 2 } });
    for (let i = 0; i < MAIL_CAP; i++) send(`a${i}`);
    mailWith("m1", [pdf("only"), { mimeType: "application/msword", filename: "r.doc", body: { attachmentId: "b", size: 100 } }]);
    await readMailbox();
    const ofM1 = () => sent.filter((a) => a.noticeId.startsWith("m1."));
    expect(ofM1()).toEqual([]);

    await expireCopy("m1");
    await sendMailReplies();
    await sendMailReplies();
    expect(ofM1()).toEqual([
      expect.objectContaining({ to: "alice@example.org", receiptIds: [], refused: [{ file: "r.doc", reason: "wrong_type" }], unprocessed: true, noticeId: "m1.refusalSentAt" }),
    ]);
  });

  it("sends no refusal for a message with a file put off, until a pass finishes it", async () => {
    setup({ limits: { mailUploadsPerPersonPerDay: MAIL_CAP * 2 } });
    for (let i = 0; i < MAIL_CAP; i++) send(`a${i}`);
    mailWith("m1", [
      { mimeType: "application/pdf", filename: "later.pdf", body: { data: b64(`%PDF-1.4 later ${Date.now()}`), size: 30 } },
      { mimeType: "application/msword", filename: "r.doc", body: { attachmentId: "b", size: 100 } },
    ]);
    await readMailbox();
    expect(sent.filter((a) => a.refused.length > 0)).toEqual([]);
    await readMailbox();
    expect(sent.filter((a) => a.refused.length > 0)).toEqual([expect.objectContaining({ refused: [{ file: "r.doc", reason: "wrong_type" }] })]);
  });

  it("hands over again a refusal notice whose hand-over failed, and stops once it succeeds", async () => {
    failSends = true;
    mailWith("m1", [{ mimeType: "application/msword", filename: "r.doc", body: { attachmentId: "b", size: 100 } }]);
    await readMailbox();
    failSends = false;
    sent = [];
    await readMailbox();
    await readMailbox();
    expect(sent).toHaveLength(1);
  });

  it("keeps a refusal owed when finance discards the message's other file before it is sent", async () => {
    setup({ replies: undefined, limits: { mailUploadsPerPersonPerDay: 0 } });
    mailWith("m1", [
      { mimeType: "application/pdf", filename: "good.pdf", body: { data: b64(`%PDF-1.4 good ${Date.now()}`), size: 30 } },
      { mimeType: "application/msword", filename: "r.doc", body: { attachmentId: "b", size: 100 } },
    ]);
    await readMailbox();
    actAs(FINANCE);
    const [item] = await db.receiptMailItem.findMany();
    await mailQueueService.discard(item.id, { reason: "not a receipt" });
    expect((await db.receiptMailReply.findFirstOrThrow()).doneAt).toBeNull();
  });

  it("at the held ceiling tells the sender nothing, and acknowledges the receipt the file becomes once the ceiling clears", async () => {
    setup({ limits: { mailUploadsPerPersonPerDay: 0 } });
    await fillToCeiling();
    send("m1");
    expect(await readMailbox()).toMatchObject({ overCeiling: 1, rejected: 0 });
    expect(sent).toEqual([]);
    expect(await db.receiptMailItem.count({ where: { gmailMessageId: "m1" } })).toBe(0);

    await db.receiptMailItem.deleteMany({ where: { gmailMessageId: { startsWith: "old" } } });
    setup();
    expect(await readMailbox()).toMatchObject({ receipts: 1, overCeiling: 0 });
    const [receipt] = await db.receipt.findMany();
    expect(sent).toEqual([expect.objectContaining({ receiptIds: [receipt.id], refused: [] })]);
  });

  it("still names a file refused at the sender cap when a later file's read failed on that pass", async () => {
    setup({ limits: { mailWaitingPerSender: 0 } });
    const b = Buffer.from(`%PDF-1.4 b ${Date.now()}`);
    const bHash = createHash("sha256").update(b).digest("hex");
    mailWith("m1", [
      { mimeType: "application/pdf", filename: "a.pdf", body: { data: b64(`%PDF-1.4 a ${Date.now()}`), size: 30 } },
      { mimeType: "application/pdf", filename: "b.pdf", body: { data: b.toString("base64url"), size: b.length } },
    ]);
    // b's ledger lookup fails on this pass, after a was refused at the cap.
    const ledger = getPrisma().receiptMailItem;
    const findUnique = ledger.findUnique;
    const lookup = vi.spyOn(ledger, "findUnique").mockImplementation(function (this: typeof ledger, args) {
      if (args.where.gmailMessageId_attachmentHash?.attachmentHash === bHash) throw new Error("read failed");
      return findUnique.call(this, args);
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await readMailbox()).toMatchObject({ rejected: 1, failed: 1 });
    expect(sent).toEqual([]);

    lookup.mockRestore();
    setup();
    await readMailbox();
    const [receipt] = await db.receipt.findMany();
    expect(sent).toEqual([expect.objectContaining({ receiptIds: [receipt.id], refused: [{ file: "a.pdf", reason: "sender_cap", waiting: 0 }] })]);
  });

  it("still names a stored refusal when every file of the message is already in the ledger", async () => {
    const bytes = Buffer.from("%PDF-1.4 a");
    mailWith("m1", [{ mimeType: "application/pdf", filename: "a.pdf", body: { data: bytes.toString("base64url"), size: bytes.length } }]);
    await db.receiptMailItem.create({
      data: {
        orgId: TEST_ORG_ID, gmailMessageId: "m1", attachmentHash: "h", receivedAt: new Date(), senderAddress: "alice@example.org", status: "refused", dmarcVerdict: "pass",
        refusal: { file: "a.pdf", reason: "ceiling" },
      },
    });
    // The pass that stored the refusal put a file off, so it left the message at risk.
    await db.receiptMailAtRisk.create({ data: { orgId: TEST_ORG_ID, gmailMessageId: "m1", receivedAt: new Date() } });
    expect(await readMailbox()).toMatchObject({ skipped: 1 });
    expect(sent).toEqual([expect.objectContaining({ receiptIds: [], refused: [{ file: "a.pdf", reason: "ceiling" }] })]);
  });

  it("hands a copy whose hand-over failed over again on every run, under the same key, until it succeeds", async () => {
    failSends = true;
    send("m1");
    await readMailbox();
    for (let i = 0; i < 4; i++) await sendMailReplies();
    expect(sent).toHaveLength(5);
    expect(new Set(keys)).toEqual(new Set([replyKey("m1.senderSentAt")]));
    expect(await db.receiptMailReply.findFirstOrThrow()).toMatchObject({ senderSentAt: null, doneAt: null, claimedAt: null });

    failSends = false;
    await sendMailReplies();
    await sendMailReplies();
    expect(sent).toHaveLength(6);
    expect(await db.receiptMailReply.findFirstOrThrow()).toMatchObject({ senderSentAt: expect.any(Date), doneAt: expect.any(Date) });
  });

  it("hands over again only the copy whose hand-over failed", async () => {
    send("m1", { from: "helper@example.org" });
    await readMailbox();
    actAs(FINANCE);
    const [item] = await db.receiptMailItem.findMany();
    await mailQueueService.assign(item.id, { email: "bob@example.org" });
    let calls = 0;
    configure({
      replies: {
        contactOf: async (id) => CONTACTS[id] ?? null,
        post: async (ack) => {
          sent.push(ack);
          if (++calls === 2) throw new Error("outbox down");
        },
      },
    });
    await sendMailReplies();
    await sendMailReplies();
    expect(sent.map((a) => a.to)).toEqual(["helper@example.org", "bob@example.org", "bob@example.org"]);
    expect(await db.receiptMailReply.findFirstOrThrow()).toMatchObject({ doneAt: expect.any(Date) });
  });

  it("never hands over a row claimed and unfinished, which was tried outside the outbox", async () => {
    send("m1");
    configure({ ocr: okOcr(), mailbox: reader, people: { submitterByEmail: async (a) => PEOPLE[a] ?? null } });
    await readMailbox();
    await db.receiptMailReply.updateMany({ data: { claimedAt: new Date() } });
    configure({
      replies: {
        contactOf: async (id) => CONTACTS[id] ?? null,
        post: async (ack) => void sent.push(ack),
      },
    });
    await sendMailReplies();
    expect(sent).toEqual([]);
  });

  it("keeps acknowledgements waiting while the host's mail out is unbound", async () => {
    configure({ ocr: okOcr(), mailbox: reader, people: { submitterByEmail: async (a) => PEOPLE[a] ?? null } });
    send("m1");
    expect(await readMailbox()).toMatchObject({ receipts: 1, replied: 0 });
    expect(await db.receiptMailReply.findFirstOrThrow()).toMatchObject({ doneAt: null });
  });
});
