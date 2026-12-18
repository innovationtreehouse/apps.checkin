import { beforeEach, expect, it } from "vitest";
import { db } from "../../db";
import type { ReimbursementAsk, ReimbursementStatus } from "../../contract";
import { receiptService } from "../../services/receiptService";
import { describeDb } from "../helpers/db";
import { ALICE, BOB, FINANCE, actAs, clearAll, configure, manualDetails, recordingPorts, stateOf, textFile, uploadRead } from "../helpers/setup";

let ports: ReturnType<typeof recordingPorts>;

const CAROL = { ...BOB, id: 104, name: "carol", firstName: "Carol", lastName: "Cole" };

beforeEach(async () => {
  await clearAll();
  ports = recordingPorts();
  configure({ receiptSink: ports.receiptSink, donorSink: ports.donorSink });
});

describeDb("submitter scope", () => {
  it("a submitter cannot see or act on another person's receipt", async () => {
    const r = await uploadRead(textFile(), "text/plain", { details: manualDetails({ receiptTotal: "1" }) });
    actAs(BOB);
    await expect(receiptService.get(r.id, "submitter")).rejects.toMatchObject({ status: 404 });
    await expect(receiptService.discard(r.id, "submitter")).rejects.toMatchObject({ status: 404 });
    await expect(receiptService.getFile(r.id, "submitter")).rejects.toMatchObject({ status: 404 });
    expect(await receiptService.listMine()).toEqual([]);
  });

  it("the reimbursee named on someone else's receipt reads, fetches and turns it; a third person gets not found", async () => {
    const r = await uploadRead(textFile("file-bytes"), "text/plain", { details: manualDetails() });
    await db.receipt.update({ where: { id: r.id }, data: { needsReimbursement: true, reimburseePersonId: BOB.id } });
    actAs(BOB);
    expect(await receiptService.get(r.id, "submitter")).toMatchObject({ id: r.id, reimburseePersonId: BOB.id });
    const file = await receiptService.getFile(r.id, "submitter");
    expect(file).toMatchObject({ uploadedByUserId: ALICE.id, reimburseePersonId: BOB.id });
    expect(await receiptService.setRotation(r.id, { rotation: 90 }, "submitter")).toEqual({ id: r.id, rotation: 90 });
    expect((await db.receipt.findUniqueOrThrow({ where: { id: r.id } })).rotation).toBe(90);

    actAs(CAROL);
    await expect(receiptService.get(r.id, "submitter")).rejects.toMatchObject({ status: 404 });
    await expect(receiptService.getFile(r.id, "submitter")).rejects.toMatchObject({ status: 404 });
    await expect(receiptService.setRotation(r.id, { rotation: 180 }, "submitter")).rejects.toMatchObject({ status: 404 });
    expect((await db.receipt.findUniqueOrThrow({ where: { id: r.id } })).rotation).toBe(90);
  });

  it("the reimbursee may not change, discard or resubmit a receipt they did not upload", async () => {
    const r = await uploadRead(textFile(), "text/plain", { details: manualDetails({ receiptTotal: "1" }) });
    await db.receipt.update({ where: { id: r.id }, data: { needsReimbursement: true, reimburseePersonId: BOB.id } });
    actAs(BOB);
    await expect(receiptService.edit(r.id, "submitter", { retailer: "Elsewhere" })).rejects.toMatchObject({ status: 404 });
    await expect(receiptService.discard(r.id, "submitter")).rejects.toMatchObject({ status: 404 });
    await expect(receiptService.resubmit(r.id, "submitter")).rejects.toMatchObject({ status: 404 });
    await expect(receiptService.acknowledgeRejection(r.id)).rejects.toMatchObject({ status: 404 });
    expect(await receiptService.listMine()).toEqual([]);
  });

  it("donor names never reach the submitter; finance reads them", async () => {
    const r = await uploadRead(textFile(), "text/plain", { details: manualDetails(), isInKind: true, donor: { self: true } });
    expect(r).not.toHaveProperty("donorFirstName");
    const mine = await receiptService.get(r.id, "submitter");
    expect(mine).not.toHaveProperty("donorFirstName");
    expect((await receiptService.listMine())[0]).not.toHaveProperty("donorLastName");
    actAs(FINANCE);
    expect(await receiptService.get(r.id, "finance")).toMatchObject({ donorFirstName: "Alice", donorLastName: "Adams" });
  });

  it("every file read is audited without bytes", async () => {
    const r = await uploadRead(textFile("file-bytes"), "text/plain", { details: manualDetails() });
    const file = await receiptService.getFile(r.id, "submitter");
    expect(file.mimeType).toBe("text/plain");
    expect(Buffer.from(file.fileBlob).toString()).toContain("file-bytes");
    expect(file.uploadedByUserId).toBe(ALICE.id);
    const row = await db.receiptAuditLog.findFirst({ where: { receiptId: r.id, action: "file_viewed" } });
    expect(row).toMatchObject({ userId: ALICE.id, valueAfter: null });
  });

  it("no receipt read returns the file column", async () => {
    const r = await uploadRead(textFile(), "text/plain", { details: manualDetails() });
    actAs(FINANCE);
    for (const v of [await receiptService.get(r.id, "finance"), ...(await receiptService.listForOrg())]) {
      expect(v).not.toHaveProperty("fileBlob");
      expect(v).not.toHaveProperty("fileKey");
    }
  });
});

describeDb("receipts awaiting their uploader", () => {
  it("counts only the caller's own receipts that wait on them", async () => {
    const upload = (retailer: string, over: Record<string, unknown> = {}, needsReimbursement = false) =>
      uploadRead(textFile(retailer), "text/plain", { details: manualDetails({ retailer, ...over }), needsReimbursement });
    expect((await upload("A", { receiptTotal: "1" })).state).toBe("validation_failed");
    expect((await upload("B", {}, true)).state).toBe("submitter_review");
    expect((await upload("C")).state).toBe("receipt_finalized");
    actAs(BOB);
    await upload("D", { receiptTotal: "1" });
    expect(await receiptService.countAwaitingSubmitter(ALICE.id)).toBe(2);
    expect(await receiptService.countAwaitingSubmitter(BOB.id)).toBe(1);
  });
});

describeDb("submitter review", () => {
  it("confirming an owed receipt finalizes it", async () => {
    const r = await uploadRead(textFile(), "text/plain", { details: manualDetails(), needsReimbursement: true });
    expect(r.state).toBe("submitter_review");
    await receiptService.submitterConfirm(r.id);
    expect(await stateOf(r.id)).toBe("receipt_finalized");
    expect(ports.calls.pushes[0]).toMatchObject({ needsReimbursement: true, reimburseePersonId: ALICE.id });
  });

  it("dropping the reimbursement clears the reimbursee", async () => {
    const r = await uploadRead(textFile(), "text/plain", { details: manualDetails(), needsReimbursement: true });
    const after = await receiptService.setReimbursement(r.id, { needsReimbursement: false });
    expect(after).toMatchObject({ needsReimbursement: false, reimburseePersonId: null, reimbursementFor: null });
    const rows = await db.receiptAuditLog.findMany({ where: { receiptId: r.id, action: "reimbursement_updated" }, orderBy: { id: "asc" } });
    expect(rows).toMatchObject([
      { userId: ALICE.id, fieldChanged: "needsReimbursement", valueBefore: "true", valueAfter: "false" },
      { userId: ALICE.id, fieldChanged: "reimburseePersonId", valueBefore: String(ALICE.id), valueAfter: null },
    ]);
  });

  it("ticking the reimbursement audits the uploader named as reimbursee", async () => {
    const r = await uploadRead(textFile(), "text/plain", { details: manualDetails(), needsReimbursement: true });
    await receiptService.setReimbursement(r.id, { needsReimbursement: false });
    await receiptService.setReimbursement(r.id, { needsReimbursement: true });
    const last = await db.receiptAuditLog.findFirst({ where: { receiptId: r.id, fieldChanged: "reimburseePersonId", action: "reimbursement_updated" }, orderBy: { id: "desc" } });
    expect(last).toMatchObject({ valueBefore: null, valueAfter: String(ALICE.id) });
  });
});

describeDb("My receipts", () => {
  it("an owed receipt reads 'not yet paid' and stays visible under Hide completed until X12 says paid", async () => {
    const owed = await uploadRead(textFile(), "text/plain", { details: manualDetails({ receiptTotal: "20" }), needsReimbursement: true });
    await receiptService.submitterConfirm(owed.id);
    const plain = await uploadRead(textFile(), "text/plain", { details: manualDetails({ receiptTotal: "20", retailer: "Other" }) });
    expect(plain.state).toBe("receipt_finalized");

    const all = await receiptService.listMine();
    expect(all.find((r) => r.id === owed.id)).toMatchObject({ reimbursement: { paidOn: null }, complete: false });
    expect(all.find((r) => r.id === plain.id)).toMatchObject({ reimbursement: null, complete: true });
    expect((await receiptService.listMine({ hideCompleted: true })).map((r) => r.id)).toEqual([owed.id]);

    const paid: ReimbursementStatus = {
      forReceipts: async (asks) => new Map(asks.map((a) => [a.receiptId, { paidOn: "2026-10-01" }])),
    };
    configure({ receiptSink: ports.receiptSink, reimbursementStatus: paid });
    expect(await receiptService.listMine({ hideCompleted: true })).toEqual([]);
  });

  it("a failing X12 reads 'status unavailable', never 'not yet paid' or an error, and keeps the owed receipt listed", async () => {
    const owed = await uploadRead(textFile(), "text/plain", { details: manualDetails(), needsReimbursement: true });
    await receiptService.submitterConfirm(owed.id);
    configure({
      receiptSink: ports.receiptSink,
      reimbursementStatus: {
        forReceipts: async () => {
          throw new Error("QuickBooks is not connected");
        },
      },
    });
    expect((await receiptService.listMine()).find((r) => r.id === owed.id)).toMatchObject({
      reimbursement: { paidOn: null, statusUnavailable: true },
      complete: false,
    });
    expect((await receiptService.listMine({ hideCompleted: true })).map((r) => r.id)).toEqual([owed.id]);
  });

  it("a receipt X12 has no status for reads 'status unavailable' and stays listed", async () => {
    const owed = await uploadRead(textFile(), "text/plain", { details: manualDetails(), needsReimbursement: true });
    await receiptService.submitterConfirm(owed.id);
    configure({
      receiptSink: ports.receiptSink,
      reimbursementStatus: { forReceipts: async () => new Map([[owed.id, { paidOn: null, statusUnavailable: true }]]) },
    });
    expect((await receiptService.listMine()).find((r) => r.id === owed.id)).toMatchObject({
      reimbursement: { paidOn: null, statusUnavailable: true },
      complete: false,
    });
  });

  it("asks X12 only about the caller's own owed receipts", async () => {
    const asked: ReimbursementAsk[][] = [];
    configure({
      receiptSink: ports.receiptSink,
      reimbursementStatus: { forReceipts: async (asks) => (asked.push(asks), new Map()) },
    });
    const mine = await uploadRead(textFile(), "text/plain", { details: manualDetails(), needsReimbursement: true });
    actAs(BOB);
    await uploadRead(textFile(), "text/plain", { details: manualDetails({ retailer: "Bob's" }), needsReimbursement: true });
    actAs(ALICE);
    await receiptService.listMine();
    expect(asked.at(-1)).toEqual([{ receiptId: mine.id, qbEntity: null, qbTxnId: null }]);
  });
});

describeDb("a receipt finance rejected", () => {
  async function rejected(reason = "Personal purchase") {
    const r = await uploadRead(textFile(), "text/plain", { details: manualDetails({ receiptTotal: "1" }) });
    actAs(FINANCE);
    await receiptService.rejectFinancial(r.id, reason);
    actAs(ALICE);
    return r.id;
  }

  it("counts in its uploader's pill and stays listed under Hide completed, with finance's reason, until they acknowledge it", async () => {
    const id = await rejected();
    expect(await receiptService.countAwaitingSubmitter(ALICE.id)).toBe(1);
    expect((await receiptService.listMine({ hideCompleted: true })).map((r) => r.id)).toEqual([id]);
    expect((await receiptService.get(id, "submitter"))).toMatchObject({ validationNotes: "Personal purchase", rejectionUnacknowledged: true });

    expect(await receiptService.acknowledgeRejection(id)).toMatchObject({ id, rejectionUnacknowledged: false });
    expect(await receiptService.countAwaitingSubmitter(ALICE.id)).toBe(0);
    expect(await receiptService.listMine({ hideCompleted: true })).toEqual([]);
    expect((await receiptService.listMine()).find((r) => r.id === id)).toMatchObject({ complete: true, validationNotes: "Personal purchase" });
  });

  it("offers Got it to an uploader who reads the receipt with finance access", async () => {
    const id = await rejected();
    expect(await receiptService.get(id, "finance")).toMatchObject({ uploadedByUserId: ALICE.id, rejectionUnacknowledged: true });
    await receiptService.acknowledgeRejection(id);
    expect(await receiptService.get(id, "finance")).toMatchObject({ rejectionUnacknowledged: false });
  });

  it("a repeat acknowledgement does nothing, and only one is audited", async () => {
    const id = await rejected();
    await receiptService.acknowledgeRejection(id);
    await receiptService.acknowledgeRejection(id);
    expect(await db.receiptAuditLog.count({ where: { receiptId: id, action: "rejection_acknowledged", userId: ALICE.id } })).toBe(1);
  });

  it("only the uploader acknowledges, and only a rejected receipt", async () => {
    const id = await rejected();
    actAs(BOB);
    await expect(receiptService.acknowledgeRejection(id)).rejects.toMatchObject({ status: 404 });
    expect(await receiptService.countAwaitingSubmitter(ALICE.id)).toBe(1);
    actAs(ALICE);
    const open = await uploadRead(textFile("open"), "text/plain", { details: manualDetails({ retailer: "Open", receiptTotal: "1" }) });
    await expect(receiptService.acknowledgeRejection(open.id)).rejects.toMatchObject({ status: 400 });
  });
});
