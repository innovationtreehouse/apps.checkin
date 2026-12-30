import type { ReceiptState } from "@checkin/receipt-types";
import { beforeEach, expect, it } from "vitest";
import { db } from "../../db";
import type { OutcomeNotice, ReceiptConfig, ReceiptPrincipal } from "../../contract";
import { inertReimbursees } from "../../runtime";
import { sendOutcomeNotices } from "../../services/outcomeNotices";
import { receiptService } from "../../services/receiptService";
import { describeDb, placeIn } from "../helpers/db";
import { ALICE, BOB, FINANCE, actAs, clearAll, configure, manualDetails, recordingPorts, textFile, uploadRead } from "../helpers/setup";

/** ALICE merged into SURVIVOR; GONE names nobody. */
const SURVIVOR: ReceiptPrincipal = { id: 201, name: "sam", firstName: "Sam", lastName: "Stays", isAdult: true };
const HOUSEMATE: ReceiptPrincipal = { id: 202, name: "hal", firstName: "Hal", lastName: "Stays", isAdult: true };
const BOARD: ReceiptPrincipal = { id: 203, name: "bea", firstName: "Bea", lastName: "Board", isAdult: true, isBoardMember: true };
const GONE = 999;
const NO_ACCOUNT = 300;

const personIds: NonNullable<ReceiptConfig["personIds"]> = {
  liveIds: async (ids) => new Map(ids.map((id) => [id, id === GONE ? null : id === ALICE.id ? SURVIVOR.id : id])),
  storedIdsOf: async (id) => (id === SURVIVOR.id ? [SURVIVOR.id, ALICE.id] : [id]),
};
const households: NonNullable<ReceiptConfig["households"]> = {
  householdOf: async (ids) => (ids.includes(SURVIVOR.id) ? [SURVIVOR.id, HOUSEMATE.id] : []),
};

let ports = recordingPorts();
let awaiting: Array<{ receiptId: string; reimburseePersonId: number; changedFields: string[] }> = [];
let confirmedFor: number[] = [];

/** Before the merge: every id names itself. */
function beforeMerge(): void {
  configure({ receiptSink: ports.receiptSink });
}
function afterMerge(over: Partial<ReceiptConfig> = {}): void {
  configure({
    receiptSink: ports.receiptSink,
    personIds,
    households,
    submitterConfirmations: {
      awaiting: async () => awaiting,
      awaitingFor: async (ids) => awaiting.filter((a) => ids.includes(a.reimburseePersonId)),
      confirm: async (_id, reimburseeId) => {
        confirmedFor.push(reimburseeId);
        return true;
      },
      confirmable: async (ids) => ids,
    },
    ...over,
  });
}

async function aliceUploads(input: Record<string, unknown> = {}): Promise<string> {
  beforeMerge();
  actAs(ALICE);
  return (await uploadRead(textFile(), "text/plain", { details: manualDetails(), ...input })).id;
}

/** A receipt open for finance to decide. */
async function aliceOpenReceipt(): Promise<string> {
  const id = await aliceUploads({ needsReimbursement: true });
  await placeIn({ id }, "financial_review");
  return id;
}

async function aliceIn(state: ReceiptState, input: Record<string, unknown> = {}): Promise<string> {
  const id = await aliceUploads(input);
  await placeIn({ id }, state);
  return id;
}

beforeEach(async () => {
  await clearAll();
  ports = recordingPorts();
  awaiting = [];
  confirmedFor = [];
});

describeDb("after merging A into B", () => {
  it("B sees A's receipt and its file, and the stored row still names A", async () => {
    const id = await aliceUploads();
    afterMerge();
    actAs(SURVIVOR);
    expect((await receiptService.listMine()).map((r) => r.id)).toEqual([id]);
    const receipt = await receiptService.get(id, "submitter");
    expect(receipt.uploadedByUserId).toBe(SURVIVOR.id);
    expect((await receiptService.getFile(id, "submitter")).uploadedByUserId).toBe(SURVIVOR.id);
    expect((await db.receipt.findUniqueOrThrow({ where: { id } })).uploadedByUserId).toBe(ALICE.id);
  });

  it("B opens, fetches and turns a receipt someone else uploaded that names A as reimbursee", async () => {
    const id = await aliceUploads({ needsReimbursement: true });
    await db.receipt.update({ where: { id }, data: { uploadedByUserId: BOB.id } });
    afterMerge();
    actAs(SURVIVOR);
    expect(await receiptService.get(id, "submitter")).toMatchObject({ uploadedByUserId: BOB.id, reimburseePersonId: SURVIVOR.id });
    expect((await receiptService.getFile(id, "submitter")).reimburseePersonId).toBe(SURVIVOR.id);
    expect(await receiptService.setRotation(id, { rotation: 90 }, "submitter")).toEqual({ id, rotation: 90 });
    expect((await db.receipt.findUniqueOrThrow({ where: { id } })).reimburseePersonId).toBe(ALICE.id);
  });

  it("B's copy of A's receipt names A's copy, stamped with B as its uploader", async () => {
    const original = await aliceUploads();
    afterMerge();
    actAs(SURVIVOR);
    const copy = await uploadRead(textFile(), "text/plain", { details: manualDetails() });
    expect((await receiptService.get(copy.id, "submitter")).duplicateNotice).toMatchObject({ matchId: original, uploadedByUserId: SURVIVOR.id });
  });

  it("an unrelated caller still does not see it", async () => {
    const id = await aliceUploads();
    afterMerge();
    actAs(BOB);
    expect(await receiptService.listMine()).toEqual([]);
    await expect(receiptService.get(id, "submitter")).rejects.toMatchObject({ status: 404 });
    await expect(receiptService.getFile(id, "submitter")).rejects.toMatchObject({ status: 404 });
  });

  it("a finance holder who is the merged person is refused", async () => {
    const id = await aliceOpenReceipt();
    afterMerge();
    actAs(SURVIVOR);
    await expect(receiptService.approveFinancial(id)).rejects.toMatchObject({ status: 403 });
    await expect(receiptService.rejectFinancial(id, "no")).rejects.toMatchObject({ status: 403 });
  });

  it("a finance holder in the survivor's household is refused", async () => {
    const id = await aliceOpenReceipt();
    afterMerge();
    actAs(HOUSEMATE);
    await expect(receiptService.approveFinancial(id)).rejects.toMatchObject({ status: 403 });
  });

  it("an id that names nobody live is refused for everyone, never cleared", async () => {
    const id = await aliceOpenReceipt();
    await db.receipt.update({ where: { id }, data: { uploadedByUserId: GONE } });
    afterMerge();
    actAs(FINANCE);
    await expect(receiptService.approveFinancial(id)).rejects.toMatchObject({ status: 403 });
    expect((await db.receiptDetail.findUniqueOrThrow({ where: { id } })).stage).toBe("financial_review");
  });

  it("an unrelated finance holder may still decide", async () => {
    const id = await aliceOpenReceipt();
    afterMerge();
    actAs(FINANCE);
    await receiptService.rejectFinancial(id, "personal");
    expect((await db.receiptDetail.findUniqueOrThrow({ where: { id } })).stage).toBe("rejected");
  });

  it("B confirms what waits for A in review, and is counted", async () => {
    const id = await aliceUploads({ needsReimbursement: true, reimburseePersonId: undefined });
    await db.receipt.update({ where: { id }, data: { uploadedByUserId: BOB.id } });
    afterMerge();
    actAs(SURVIVOR);
    expect((await receiptService.listConfirmations()).map((c) => [c.id, c.reimburseePersonId])).toEqual([[id, SURVIVOR.id]]);
    expect(await receiptService.countToConfirm(SURVIVOR.id)).toBe(1);
    await receiptService.confirmAsReimbursee(id);
    expect((await db.receiptDetail.findUniqueOrThrow({ where: { id } })).reviewedByUserId).toBe(SURVIVOR.id);
  });

  it("once the expense exists, B confirms and expense is told the id it knows", async () => {
    const id = await aliceUploads({ needsReimbursement: true });
    await db.receipt.update({ where: { id }, data: { uploadedByUserId: BOB.id, pushedAt: new Date() } });
    await placeIn({ id }, "receipt_finalized");
    awaiting = [{ receiptId: id, reimburseePersonId: ALICE.id, changedFields: [] }];
    afterMerge();
    actAs(SURVIVOR);
    expect((await receiptService.listConfirmations()).map((c) => c.id)).toEqual([id]);
    await receiptService.confirmAsReimbursee(id);
    expect(confirmedFor).toEqual([ALICE.id]);
  });

  it("A's own confirmation travels as the survivor's, not as signed on someone's behalf", async () => {
    const id = await aliceUploads({ needsReimbursement: true });
    await receiptService.submitterConfirm(id);
    await db.receipt.update({ where: { id }, data: { pushedAt: null } });
    ports.calls.pushes.length = 0;
    afterMerge();
    actAs(FINANCE);
    await receiptService.push(id);
    expect(ports.calls.pushes[0]).toMatchObject({ submitterId: SURVIVOR.id, submitterConfirmation: { confirmedByPersonId: SURVIVOR.id, onBehalfByPersonId: undefined } });
  });

  it.each([
    ["the survivor", ALICE.id, SURVIVOR.id],
    ["the stored id when it names nobody live", GONE, GONE],
  ])("an approval travels naming %s, and the push goes through", async (_label, stored, pushed) => {
    const id = await aliceUploads();
    await db.receipt.update({ where: { id }, data: { uploadedByUserId: BOB.id, pushedAt: null } });
    await placeIn({ id }, "receipt_finalized");
    await db.receiptFinanceReview.create({ data: { receiptId: id, outcome: "approved", reasons: ["tax"], decidedByUserId: stored } });
    ports.calls.pushes.length = 0;
    afterMerge();
    actAs(FINANCE);
    await receiptService.push(id);
    expect(ports.calls.pushes[0].financeReview?.decidedByPersonId).toBe(pushed);
    expect((await db.receipt.findUniqueOrThrow({ where: { id } })).pushedAt).not.toBeNull();
    expect((await db.receiptFinanceReview.findUniqueOrThrow({ where: { receiptId: id } })).decidedByUserId).toBe(stored);
  });

  it("an outcome notice names the survivor, once when they are both uploader and reimbursee", async () => {
    const id = await aliceUploads({ needsReimbursement: true });
    await db.receipt.update({ where: { id }, data: { reimburseePersonId: SURVIVOR.id } });
    await placeIn({ id }, "submitter_review");
    const sent: Array<{ notice: OutcomeNotice; to: string }> = [];
    afterMerge({ outcomeMail: { post: async (notice, to) => void sent.push({ notice, to }) } });
    actAs(FINANCE);
    await receiptService.rejectFinancial(id, "personal");
    await sendOutcomeNotices([id]);
    expect(sent.map((s) => [s.to, s.notice.uploaderPersonId])).toEqual([["uploader", SURVIVOR.id]]);
  });

  it("B's reimbursements include what was owed to A, and leave out what A uploaded", async () => {
    const owed = await aliceIn("receipt_finalized", { needsReimbursement: true });
    await db.receipt.update({ where: { id: owed }, data: { uploadedByUserId: BOB.id } });
    await aliceIn("receipt_finalized", { needsReimbursement: true });
    afterMerge();
    actAs(SURVIVOR);
    expect((await receiptService.listReimbursedToMe()).map((r) => [r.id, r.reimburseePersonId])).toEqual([[owed, SURVIVOR.id]]);
    actAs(BOB);
    expect(await receiptService.listReimbursedToMe()).toEqual([]);
  });

  it("B's pill counts what waits on A, less a reimbursement someone else confirms", async () => {
    await aliceIn("submitter_review", { needsReimbursement: true });
    await aliceIn("rejected");
    const forBob = await aliceIn("submitter_review", { needsReimbursement: true });
    await db.receipt.update({ where: { id: forBob }, data: { reimburseePersonId: BOB.id } });
    afterMerge();
    expect(await receiptService.countAwaitingSubmitter(SURVIVOR.id)).toBe(2);
    expect(await receiptService.countAwaitingSubmitter(BOB.id)).toBe(0);
  });

  it("B's needs-attention list includes A's receipt, and an unrelated caller's does not", async () => {
    const id = await aliceIn("validation_failed");
    afterMerge();
    actAs(SURVIVOR);
    expect((await receiptService.listNeedsAttention("submitter")).map((r) => r.id)).toEqual([id]);
    actAs(BOB);
    expect(await receiptService.listNeedsAttention("submitter")).toEqual([]);
  });

  it("the Board cannot confirm on behalf of a reimbursee who names nobody live", async () => {
    const noAccount = { reimbursees: { ...inertReimbursees, withoutAccount: async (ids: number[]) => ids } };
    const id = await aliceIn("submitter_review", { needsReimbursement: true });
    await db.receipt.update({ where: { id }, data: { uploadedByUserId: BOB.id, reimburseePersonId: GONE } });
    afterMerge(noAccount);
    actAs(BOARD);
    expect(await receiptService.listConfirmations()).toEqual([]);
    expect(await receiptService.countToConfirm(BOARD.id, true)).toBe(0);
    await expect(receiptService.confirmAsReimbursee(id, "no account")).rejects.toMatchObject({ status: 403 });
    expect((await db.receiptDetail.findUniqueOrThrow({ where: { id } })).stage).toBe("submitter_review");

    await db.receipt.update({ where: { id }, data: { reimburseePersonId: NO_ACCOUNT } });
    expect((await receiptService.listConfirmations()).map((c) => c.id)).toEqual([id]);
    expect(await receiptService.countToConfirm(BOARD.id, true)).toBe(1);
  });
});
