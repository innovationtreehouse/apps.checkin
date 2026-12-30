import { beforeEach, expect, it, vi } from "vitest";
import { db } from "../../db";
import { intakeMailedReceipt, readQueued, receiptService } from "../../services/receiptService";
import { drainOcrQueue } from "../../services/ocrDrain";
import { orgSettingsService } from "../../services/orgSettingsService";
import { OCR_OFF_NOTE, OCR_PAUSED_NOTE } from "../../lib/ocrOff";
import type { ReceiptLimits } from "../../lib/limits";
import { describeDb } from "../helpers/db";
import { ALICE, FINANCE, actAs, clearAll, configure, failingOcr, okOcr, recordingPorts, settleReads, stateOf, textFile, uploadRead, retryRead } from "../helpers/setup";

const LIMITS: ReceiptLimits = {
  uploadsPerPersonPerDay: 100,
  mailUploadsPerPersonPerDay: 100,
  mailUploadsPerRaisedPersonPerDay: 100,
  mailWaitingPerSender: 100,
  uploadBytesPerPersonPerDay: 10 * 1024 * 1024,
  uploadBytesPerDay: 10 * 1024 * 1024,
  ocrCallsPerPersonPerDay: 100,
};

function withOcr(ocr = okOcr(), ocrCallsPerPersonPerDay = 100) {
  const extract = vi.fn(ocr.extract);
  configure({ receiptSink: recordingPorts().receiptSink, ocr: { extract }, limits: { ...LIMITS, ocrCallsPerPersonPerDay } });
  return extract;
}

const mailed = (label: string) => intakeMailedReceipt(ALICE, Buffer.from(`${label} with enough text to be read`), "text/plain", async () => undefined);

async function turnOcrOff() {
  actAs(FINANCE);
  await orgSettingsService.setOcrSwitch({ ocrEnabled: false });
  actAs(ALICE);
}

const ocrCalls = () => db.receiptAuditLog.count({ where: { action: "ocr_call" } });

beforeEach(async () => {
  await clearAll();
});

describeDb("automatic reading switch", () => {
  it("is on by default", async () => {
    withOcr();
    expect(await orgSettingsService.ocrSwitch()).toEqual({ ocrEnabled: true });
  });

  it("records who turned it off, and changes only through its own update", async () => {
    withOcr();
    await turnOcrOff();
    expect(await orgSettingsService.ocrSwitch()).toEqual({ ocrEnabled: false });
    expect(await db.receiptAuditLog.findMany({ where: { action: "settings_updated" } })).toEqual([
      expect.objectContaining({ userId: FINANCE.id, fieldChanged: "ocrEnabled", valueBefore: "true", valueAfter: "false" }),
    ]);
    actAs(FINANCE);
    await expect(orgSettingsService.update({ ocrEnabled: true })).rejects.toMatchObject({ status: 400 });
  });

  it("while off, an upload calls no model, reserves no call and waits in the queue with the paused note", async () => {
    const extract = withOcr();
    await turnOcrOff();
    const r = await uploadRead(textFile(), "text/plain", {});
    expect(r.state).toBe("ocr_queued");
    expect(r.validationNotes).toBe(OCR_PAUSED_NOTE);
    expect(extract).not.toHaveBeenCalled();
    expect(await ocrCalls()).toBe(0);
  });

  it("while off, retry refuses with 503 and calls no model", async () => {
    const extract = withOcr(failingOcr("data"));
    const failed = await uploadRead(textFile(), "text/plain", {});
    expect(extract).toHaveBeenCalledTimes(1);
    await turnOcrOff();
    await expect(retryRead(failed.id, "submitter")).rejects.toMatchObject({ status: 503, message: OCR_OFF_NOTE });
    expect(extract).toHaveBeenCalledTimes(1);
    expect(await ocrCalls()).toBe(1);
    expect(await stateOf(failed.id)).toBe("ocr_failed");
  });

  it("while off, a mailed receipt calls no model and waits in the queue with the paused note", async () => {
    const extract = withOcr();
    await turnOcrOff();
    const id = await intakeMailedReceipt(ALICE, textFile(), "text/plain", async () => undefined);
    expect(await db.receiptDetail.findUnique({ where: { id } })).toMatchObject({ stage: "ocr_queued", validationNotes: OCR_PAUSED_NOTE });
    expect(extract).not.toHaveBeenCalled();
    expect(await ocrCalls()).toBe(0);
  });

  it("switched off after a receipt was queued, its reading leaves it queued with the paused note and calls no model", async () => {
    const extract = withOcr();
    const id = await intakeMailedReceipt(ALICE, textFile(), "text/plain", async () => undefined);
    expect(await stateOf(id)).toBe("ocr_queued");
    await turnOcrOff();
    expect(await readQueued(id, ALICE)).toBe("paused");
    expect(await db.receiptDetail.findUnique({ where: { id } })).toMatchObject({ stage: "ocr_queued", validationNotes: OCR_PAUSED_NOTE });
    expect(extract).not.toHaveBeenCalled();
    expect(await ocrCalls()).toBe(0);
  });

  it("turned back on, reading works again", async () => {
    const extract = withOcr();
    await turnOcrOff();
    actAs(FINANCE);
    await orgSettingsService.setOcrSwitch({ ocrEnabled: true });
    actAs(ALICE);
    const r = await uploadRead(textFile(), "text/plain", {});
    expect(r.state).not.toBe("ocr_failed");
    expect(extract).toHaveBeenCalledTimes(1);
  });

  it("while off, the drain reads nothing; switched back on, the next drain reads what waited", async () => {
    let n = 0;
    const extract = withOcr({ extract: (...args) => okOcr({ retailer: `Store ${++n}` }).extract(...args) });
    await turnOcrOff();
    const first = await mailed("first receipt");
    const second = await mailed("second receipt");
    expect(await drainOcrQueue(Date.now() + 60_000)).toEqual({ read: 0, failed: 0, waiting: 2 });
    expect(extract).not.toHaveBeenCalled();

    actAs(FINANCE);
    await orgSettingsService.setOcrSwitch({ ocrEnabled: true });
    expect(await drainOcrQueue(Date.now() + 60_000)).toEqual({ read: 2, failed: 0, waiting: 0 });
    expect([await stateOf(first), await stateOf(second)]).toEqual(["submitter_review", "submitter_review"]);
  });

  it("keeps details typed while reading was off, and fills the rest once it is back on", async () => {
    withOcr();
    await turnOcrOff();
    const id = await mailed("receipt typed into while paused");
    await receiptService.edit(id, "submitter", { retailer: "Typed Store" });
    actAs(FINANCE);
    await orgSettingsService.setOcrSwitch({ ocrEnabled: true });
    await drainOcrQueue(Date.now() + 60_000);
    expect(await db.receiptDetail.findUnique({ where: { id } })).toMatchObject({ stage: "submitter_review", retailer: "Typed Store", receiptTotalCents: 500 });
  });

  it("while off, finance's \"Read this one\" reads only that receipt, charged to its uploader", async () => {
    const extract = withOcr();
    await turnOcrOff();
    const chosen = await mailed("receipt finance reads now");
    const other = await mailed("receipt left waiting");
    actAs(FINANCE);
    await receiptService.retryOcr(chosen, "finance");
    await settleReads();
    expect(await stateOf(chosen)).toBe("submitter_review");
    expect(await db.receiptDetail.findUnique({ where: { id: other } })).toMatchObject({ stage: "ocr_queued", validationNotes: OCR_PAUSED_NOTE });
    expect(extract).toHaveBeenCalledTimes(1);
    expect(await db.receiptAuditLog.findMany({ where: { action: "ocr_call" }, select: { userId: true } })).toEqual([{ userId: ALICE.id }]);
    expect(await db.receiptAuditLog.count({ where: { action: "ocr_read_one", receiptId: chosen, userId: FINANCE.id } })).toBe(1);
  });

  it("\"Read this one\" still respects the uploader's allowance", async () => {
    const extract = withOcr(okOcr(), 1);
    await uploadRead(textFile(), "text/plain", {});
    await turnOcrOff();
    const id = await mailed("receipt over the uploader's allowance");
    actAs(FINANCE);
    await receiptService.retryOcr(id, "finance");
    await settleReads();
    expect(await db.receiptDetail.findUnique({ where: { id } })).toMatchObject({ stage: "ocr_queued", validationNotes: expect.stringMatching(/allowance is used up/) });
    expect(extract).toHaveBeenCalledTimes(1);
  });

  it("a submitter cannot read a queued receipt while reading is off", async () => {
    const extract = withOcr();
    await turnOcrOff();
    const id = await mailed("receipt its sender tries to read");
    await expect(receiptService.retryOcr(id, "submitter")).rejects.toMatchObject({ status: expect.any(Number) });
    await settleReads();
    expect(await stateOf(id)).toBe("ocr_queued");
    expect(extract).not.toHaveBeenCalled();
  });
});
