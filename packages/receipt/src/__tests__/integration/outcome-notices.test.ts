import type { ReceiptState } from "@checkin/receipt-types";
import { beforeEach, expect, it, vi } from "vitest";
import { db } from "../../db";
import type { OutcomeNotice } from "../../contract";
import { oweOutcomeNotice, stuckNoticeReason, sweepOutcomeNotices } from "../../services/outcomeNotices";
import { receiptService } from "../../services/receiptService";
import { retryStuckItem, stuckItems } from "../../stuckItems";
import { describeDb, placeIn } from "../helpers/db";
import { ALICE, BOB, FINANCE, TEST_ORG_ID, actAs, approveFinancial, clearAll, configure, manualDetails, recordingPorts, stateOf, textFile, uploadRead } from "../helpers/setup";

vi.mock("../../services/outcomeNotices", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../services/outcomeNotices")>();
  return { ...real, oweOutcomeNotice: vi.fn(real.oweOutcomeNotice) };
});

type Sent = { notice: OutcomeNotice; to: "uploader" | "reimbursee"; key: string };

/** What the host's outbox holds: one row per key, however often a copy is handed over. */
let sent: Sent[];
let failHandOver: boolean;

function setup(bound = true): void {
  configure({
    receiptSink: recordingPorts().receiptSink,
    outcomeMail: bound
      ? {
          post: async (notice, to, key) => {
            if (failHandOver) throw new Error("outbox down");
            if (!sent.some((s) => s.key === key)) sent.push({ notice, to, key });
          },
        }
      : undefined,
  });
}

beforeEach(async () => {
  await clearAll();
  sent = [];
  failHandOver = false;
  setup();
});

/** ALICE's receipt, never pushed (its total disagrees with its lines), moved straight to `state`, reimbursing `reimburseePersonId` when given. */
async function aliceReceiptIn(state: ReceiptState, reimburseePersonId: number | null = null): Promise<string> {
  actAs(ALICE);
  const r = await uploadRead(textFile(), "text/plain", { details: manualDetails({ retailer: "Acme Hardware", receiptDate: "2026-10-02", receiptTotal: "25.00" }) });
  await placeIn({ id: r.id }, state);
  if (reimburseePersonId !== null) await db.receipt.update({ where: { id: r.id }, data: { needsReimbursement: true, reimburseePersonId } });
  return r.id;
}

const notices = (receiptId: string) => db.receiptOutcomeNotice.findMany({ where: { receiptId } });

describeDb("receipt outcome notices", () => {
  it("owes one notice when finance rejects, and hands the uploader's copy to the outbox right after", async () => {
    const id = await aliceReceiptIn("financial_review");
    actAs(FINANCE);
    await receiptService.rejectFinancial(id, "not a club purchase");

    expect(await notices(id)).toEqual([expect.objectContaining({ orgId: TEST_ORG_ID, event: "receipt_rejected", doneAt: expect.any(Date) })]);
    expect(sent).toEqual([
      {
        to: "uploader",
        key: `receipt-outcome-${id}-receipt_rejected-uploader`,
        notice: { receiptId: id, outcome: "receipt_rejected", uploaderPersonId: ALICE.id, reimburseePersonId: null, retailer: "Acme Hardware", receiptDate: "2026-10-02" },
      },
    ]);
  });

  it("hands over a separate copy for the person reimbursed when that is someone else", async () => {
    const id = await aliceReceiptIn("submitter_review", BOB.id);
    actAs(FINANCE);
    await receiptService.rejectFinancial(id, "personal purchase");

    expect(sent.map((s) => s.to)).toEqual(["uploader", "reimbursee"]);
    expect(await notices(id)).toEqual([expect.objectContaining({ doneAt: expect.any(Date) })]);
  });

  it("hands over one copy when the uploader is the person reimbursed", async () => {
    const id = await aliceReceiptIn("submitter_review", ALICE.id);
    actAs(FINANCE);
    await receiptService.rejectFinancial(id, "personal purchase");
    expect(sent.map((s) => s.to)).toEqual(["uploader"]);
  });

  it("owes a notice for each copy Keep this one rejects", async () => {
    const file = textFile();
    actAs(ALICE);
    const a = await uploadRead(file, "text/plain", {});
    const b = await uploadRead(file, "text/plain", { details: manualDetails() });
    actAs(FINANCE);
    await receiptService.keepThisOne(b.id, [a.id, b.id]);

    expect(await stateOf(a.id)).toBe("rejected");
    expect(await notices(a.id)).toHaveLength(1);
    expect(await notices(b.id)).toHaveLength(0);
    expect(sent.map((s) => s.notice.receiptId)).toEqual([a.id]);
  });

  it("owes nothing for any other ending: a discard, an approval, a finalized receipt", async () => {
    const discarded = await aliceReceiptIn("submitter_review");
    await receiptService.discard(discarded, "submitter");
    const approved = await aliceReceiptIn("financial_review");
    actAs(FINANCE);
    await approveFinancial(approved);
    actAs(ALICE);
    const finalized = await uploadRead(textFile(), "text/plain", { details: manualDetails({ retailer: "Elsewhere" }) });

    expect(await stateOf(discarded)).toBe("discarded");
    expect(await stateOf(finalized.id)).toBe("receipt_finalized");
    expect(await db.receiptOutcomeNotice.count()).toBe(0);
    expect(sent).toEqual([]);
  });

  it("writes no second notice for a second reject or a replayed write", async () => {
    const id = await aliceReceiptIn("financial_review");
    actAs(FINANCE);
    await receiptService.rejectFinancial(id, "late");
    await expect(receiptService.rejectFinancial(id, "again")).rejects.toMatchObject({ status: 400 });
    await db.$transaction((tx) => oweOutcomeNotice(tx, TEST_ORG_ID, id, "receipt_rejected"));

    expect(await notices(id)).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });

  it("commits the notice with the state change and rolls it back with it", async () => {
    const id = await aliceReceiptIn("financial_review");
    const real = await vi.importActual<typeof import("../../services/outcomeNotices")>("../../services/outcomeNotices");
    vi.mocked(oweOutcomeNotice).mockImplementationOnce(async (...args) => {
      await real.oweOutcomeNotice(...args);
      expect(await args[0].receiptOutcomeNotice.count({ where: { receiptId: id } })).toBe(1);
      throw new Error("crash before commit");
    });
    actAs(FINANCE);
    await expect(receiptService.rejectFinancial(id, "late")).rejects.toThrow("crash before commit");
    expect(await stateOf(id)).toBe("financial_review");
    expect(await notices(id)).toHaveLength(0);
    expect(sent).toEqual([]);

    await receiptService.rejectFinancial(id, "late");
    expect(await stateOf(id)).toBe("rejected");
    expect(await notices(id)).toHaveLength(1);
  });

  it("keeps the notice owed while the host's mail out is unbound, and the sweep hands it over once bound", async () => {
    setup(false);
    const id = await aliceReceiptIn("financial_review", BOB.id);
    actAs(FINANCE);
    await receiptService.rejectFinancial(id, "late");
    expect(await sweepOutcomeNotices()).toEqual({ handedOver: 0, failed: 0 });
    expect(await notices(id)).toEqual([expect.objectContaining({ doneAt: null })]);

    setup();
    expect(await sweepOutcomeNotices()).toEqual({ handedOver: 1, failed: 0 });
    expect(await sweepOutcomeNotices()).toEqual({ handedOver: 0, failed: 0 });
    expect(sent.map((s) => s.to)).toEqual(["uploader", "reimbursee"]);
  });

  it("a hand-over that fails leaves the notice stuck on the Problems list; the sweep skips it and Retry hands both copies over under the same keys", async () => {
    failHandOver = true;
    const id = await aliceReceiptIn("financial_review", BOB.id);
    actAs(FINANCE);
    await receiptService.rejectFinancial(id, "late");
    const [row] = await notices(id);
    expect(row).toMatchObject({ doneAt: null, claimedAt: null, failureReason: "Not handed to the email outbox: outbox down" });
    expect(row.firstFailedAt).not.toBeNull();
    expect(await stuckItems()).toEqual([{ id: String(row.id), step: "outcome email", href: `/receipts/${id}`, failedAt: row.firstFailedAt }]);

    failHandOver = false;
    expect(await sweepOutcomeNotices()).toEqual({ handedOver: 0, failed: 0 });
    expect(sent).toEqual([]);

    expect(await stuckNoticeReason(id)).toEqual({ failureReason: "Not handed to the email outbox: outbox down" });
    await retryStuckItem({ id: String(row.id), step: "outcome email" });
    expect(await stuckNoticeReason(id)).toBeNull();
    expect(sent.map((s) => s.key)).toEqual([`receipt-outcome-${id}-receipt_rejected-uploader`, `receipt-outcome-${id}-receipt_rejected-reimbursee`]);
    expect((await notices(id))[0].doneAt).not.toBeNull();
    expect(await stuckItems()).toEqual([]);
  });

  it("the sweep counts a hand-over that fails, and a Retry that fails again answers 409 and keeps the first failure time", async () => {
    setup(false);
    const id = await aliceReceiptIn("financial_review");
    actAs(FINANCE);
    await receiptService.rejectFinancial(id, "late");
    setup();
    failHandOver = true;

    expect(await sweepOutcomeNotices()).toEqual({ handedOver: 0, failed: 1 });
    const [first] = await notices(id);

    await expect(retryStuckItem({ id: String(first.id), step: "outcome email" })).rejects.toMatchObject({ status: 409 });
    expect((await notices(id))[0]).toMatchObject({ doneAt: null, firstFailedAt: first.firstFailedAt });
    await expect(retryStuckItem({ id: "999999", step: "outcome email" })).rejects.toMatchObject({ status: 404 });
  });

  it("a notice handed over again after a crash before its stamp adds nothing to the outbox", async () => {
    const id = await aliceReceiptIn("financial_review");
    actAs(FINANCE);
    await receiptService.rejectFinancial(id, "late");
    await db.receiptOutcomeNotice.updateMany({ where: { receiptId: id }, data: { doneAt: null } });

    expect(await sweepOutcomeNotices()).toEqual({ handedOver: 1, failed: 0 });
    expect(sent).toHaveLength(1);
  });

  it("Retry hands over only the copy a send outside the outbox left unsent", async () => {
    setup(false);
    const id = await aliceReceiptIn("financial_review", BOB.id);
    actAs(FINANCE);
    await receiptService.rejectFinancial(id, "late");
    await db.receiptOutcomeNotice.updateMany({ where: { receiptId: id }, data: { uploaderSentAt: new Date(), firstFailedAt: new Date(), failureReason: "To the reimbursee: smtp down" } });
    const [row] = await notices(id);

    setup();
    await retryStuckItem({ id: String(row.id), step: "outcome email" });
    expect(sent.map((s) => s.key)).toEqual([`receipt-outcome-${id}-receipt_rejected-reimbursee`]);
    expect((await notices(id))[0].doneAt).not.toBeNull();
  });

  it("never hands over a notice a send outside the outbox claimed", async () => {
    setup(false);
    const id = await aliceReceiptIn("financial_review");
    actAs(FINANCE);
    await receiptService.rejectFinancial(id, "late");
    await db.receiptOutcomeNotice.updateMany({ where: { receiptId: id }, data: { claimedAt: new Date() } });

    setup();
    expect(await sweepOutcomeNotices()).toEqual({ handedOver: 0, failed: 0 });
    expect(sent).toEqual([]);
    expect(await stuckItems()).toEqual([]);
  });
});
