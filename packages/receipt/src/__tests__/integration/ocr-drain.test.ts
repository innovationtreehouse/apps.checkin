import { beforeEach, expect, it, vi } from "vitest";
import { db } from "../../db";
import { drainOcrQueue, DRAIN_CAP } from "../../services/ocrDrain";
import { mailRunState, takeInMailbox } from "../../services/mailIntake";
import { intakeMailedReceipt, readQueued, receiptService } from "../../services/receiptService";
import type { OcrProvider } from "../../contract";
import { describeDb } from "../helpers/db";
import { ALICE, BOB, actAs, clearAll, configure, okOcr, recordingPorts, stateOf } from "../helpers/setup";

const LIMITS = {
  uploadsPerPersonPerDay: 100,
  mailUploadsPerPersonPerDay: 100,
  mailUploadsPerRaisedPersonPerDay: 100,
  uploadBytesPerPersonPerDay: 10 * 1024 * 1024,
  uploadBytesPerDay: 10 * 1024 * 1024,
  ocrCallsPerPersonPerDay: 100,
};

const order: string[] = [];
const recordingOcr = (): OcrProvider => ({
  extract: async (file, ...rest) => {
    order.push(file.toString());
    return okOcr({ retailer: `Store ${order.length}` }).extract(file, ...rest);
  },
});

const queue = async (label: string, sender = ALICE, queuedAt = new Date()) => {
  const id = await intakeMailedReceipt(sender, Buffer.from(label), "text/plain", async () => undefined);
  await db.receiptDetail.update({ where: { id }, data: { ocrQueuedAt: queuedAt } });
  return id;
};

const later = () => Date.now() + 60_000;

const withOcrAllowance = (ocrCallsPerPersonPerDay: number) =>
  configure({ receiptSink: recordingPorts().receiptSink, ocr: recordingOcr(), limits: { ...LIMITS, ocrCallsPerPersonPerDay } });

/** Moves every reading call a day and an hour back, so each uploader's allowance has room again. */
const nextDay = () => db.receiptAuditLog.updateMany({ where: { action: "ocr_call" }, data: { changedAt: new Date(Date.now() - 25 * 60 * 60 * 1000) } });

beforeEach(async () => {
  await clearAll();
  order.length = 0;
  configure({ receiptSink: recordingPorts().receiptSink, ocr: recordingOcr(), limits: LIMITS });
});

describeDb("the reading drain", () => {
  it("reads waiting receipts oldest first, each charged to its uploader", async () => {
    const t = Date.now();
    await queue("receipt newer one with enough text to read", ALICE, new Date(t - 1_000));
    await queue("receipt older one with enough text to read", BOB, new Date(t - 60_000));
    expect(await drainOcrQueue(later())).toEqual({ read: 2, failed: 0, waiting: 0 });
    expect(order).toEqual(["receipt older one with enough text to read", "receipt newer one with enough text to read"]);
    expect(await db.receiptAuditLog.count({ where: { action: "ocr_call", userId: BOB.id } })).toBe(1);
    expect(await db.receiptAuditLog.count({ where: { action: "ocr_call", userId: ALICE.id } })).toBe(1);
  });

  it("stops at its cap; the rest wait for the next run", async () => {
    for (let i = 0; i <= DRAIN_CAP; i++) await queue(`receipt number ${i} with enough text to be read`);
    expect(await drainOcrQueue(later())).toEqual({ read: DRAIN_CAP, failed: 0, waiting: 1 });
  });

  it("stops at its deadline", async () => {
    await queue("receipt waiting past the deadline of the drain");
    expect(await drainOcrQueue(Date.now() - 1)).toEqual({ read: 0, failed: 0, waiting: 1 });
  });

  it("skips a receipt another reader claimed first", async () => {
    const claimed = await queue("receipt the upload reader already took");
    const waiting = await queue("receipt only the drain will read now");
    expect(await readQueued(claimed, ALICE)).toBe("read");
    expect(await drainOcrQueue(later())).toEqual({ read: 1, failed: 0, waiting: 0 });
    expect(order).toEqual(["receipt the upload reader already took", "receipt only the drain will read now"]);
    expect(await stateOf(waiting)).toBe("submitter_review");
  });

  it("over the uploader's allowance, puts the receipt back in the queue unread, and the next day's drain reads it", async () => {
    withOcrAllowance(1);
    await queue("receipt read within the daily allowance", ALICE, new Date(Date.now() - 1_000));
    const over = await queue("receipt over the daily allowance");
    expect(await drainOcrQueue(later())).toEqual({ read: 1, failed: 0, waiting: 1 });
    expect(await db.receiptDetail.findUnique({ where: { id: over } })).toMatchObject({ state: "ocr_queued", validationNotes: expect.stringMatching(/Will be read automatically tomorrow/) });
    expect(await db.receiptAuditLog.count({ where: { action: "ocr_call", userId: ALICE.id } })).toBe(1);

    await nextDay();
    expect(await drainOcrQueue(later())).toEqual({ read: 1, failed: 0, waiting: 0 });
    expect(await stateOf(over)).toBe("submitter_review");
    expect(order).toEqual(["receipt read within the daily allowance", "receipt over the daily allowance"]);
  });

  it("passes over an uploader out of allowance for the rest of the drain, and reads other uploaders within its cap", async () => {
    withOcrAllowance(1);
    const t = Date.now();
    await queue("alice receipt read within the allowance", ALICE, new Date(t - 60_000));
    for (let i = 0; i < DRAIN_CAP + 5; i++) await queue(`alice receipt number ${i} over the allowance`, ALICE, new Date(t - 30_000 + i));
    const bobs = await queue("bob receipt queued after all of alice's", BOB, new Date(t));
    expect(await drainOcrQueue(later())).toEqual({ read: 2, failed: 0, waiting: DRAIN_CAP + 5 });
    expect(order).toEqual(["alice receipt read within the allowance", "bob receipt queued after all of alice's"]);
    expect(await stateOf(bobs)).toBe("submitter_review");
    expect(await db.receiptAuditLog.count({ where: { action: "ocr_delayed" } })).toBe(1);
  });

  it("keeps details the submitter typed while the receipt waited, and fills the rest from the reading", async () => {
    withOcrAllowance(1);
    await queue("receipt read within the daily allowance", ALICE, new Date(Date.now() - 1_000));
    const over = await queue("receipt typed into while it waits");
    await drainOcrQueue(later());
    actAs(ALICE);
    await receiptService.edit(over, "submitter", { retailer: "Typed Store" });
    expect(await stateOf(over)).toBe("ocr_queued");

    await nextDay();
    await drainOcrQueue(later());
    expect(await db.receiptDetail.findUnique({ where: { id: over } })).toMatchObject({ state: "submitter_review", retailer: "Typed Store", receiptTotalCents: 500 });
  });

  it("gives the same receipt whether or not the allowance ran out first", async () => {
    const outcome = async (ocrCallsPerPersonPerDay: number) => {
      await clearAll();
      order.length = 0;
      withOcrAllowance(ocrCallsPerPersonPerDay);
      await queue("receipt read first by the drain", ALICE, new Date(Date.now() - 1_000));
      const id = await queue("receipt that may wait a day");
      await drainOcrQueue(later());
      actAs(ALICE);
      await receiptService.edit(id, "submitter", { retailer: "Typed Store" });
      if ((await stateOf(id)) === "ocr_queued") {
        await nextDay();
        await drainOcrQueue(later());
      }
      const r = await db.receiptDetail.findUniqueOrThrow({ where: { id }, select: { state: true, retailer: true, receiptDate: true, receiptTotalCents: true } });
      const lines = await db.receiptLineItem.findMany({ where: { receiptId: id }, select: { description: true, totalPriceCents: true } });
      return { ...r, lines };
    };
    const unhurried = await outcome(100);
    expect(unhurried).toMatchObject({ state: "submitter_review", retailer: "Typed Store" });
    expect(await outcome(1)).toEqual(unhurried);
  });

  it("runs from the daily step with no mailbox bound, under the mail lease", async () => {
    const id = await queue("receipt waiting where no mailbox is bound");
    expect(await takeInMailbox()).toEqual({ status: "unbound" });
    await vi.waitFor(async () => expect(await stateOf(id)).toBe("submitter_review"), { timeout: 10_000 });
    await vi.waitFor(async () => expect((await mailRunState()).running).toBe(false), { timeout: 10_000 });
  });
});
