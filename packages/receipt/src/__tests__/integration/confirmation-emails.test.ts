/** The emails asking the person reimbursed to confirm a receipt in submitter review: when each wait owes one, and what stops it. */
import { beforeEach, expect, it } from "vitest";
import { db } from "../../db";
import type { OutcomeNotice, ReceiptPrincipal, ReceiptReimbursees } from "../../contract";
import { inertReimbursees } from "../../runtime";
import { OUTCOME_CAP, REMIND_AFTER_MS, retryOutcomeNotice, sweepOutcomeNotices } from "../../services/outcomeNotices";
import { receiptService } from "../../services/receiptService";
import { describeDb, placeIn } from "../helpers/db";
import { ALICE, BOB, FINANCE, actAs, clearAll, configure, confirmAsReimbursee, manualDetails, recordingPorts, stateOf, textFile, uploadRead } from "../helpers/setup";

const NO_ACCOUNT = 300;
const PEOPLE = new Map([[BOB.id, "Bob Baker"], [NO_ACCOUNT, "Nora Noaccount"]]);

/** What the host's outbox holds: one row per key, however often a copy is handed over. */
let sent: Array<{ notice: OutcomeNotice; to: string; key: string }>;
let failHandOver: boolean;

const reimbursees: ReceiptReimbursees = {
  ...inertReimbursees,
  byId: async (id) => ({ id, name: PEOPLE.get(id) ?? `person ${id}`, isAdult: true }),
  withoutAccount: async (ids) => ids.filter((id) => id === NO_ACCOUNT),
};

function setup(over: Parameters<typeof configure>[0] = {}): void {
  configure({
    receiptSink: recordingPorts().receiptSink,
    reimbursees,
    outcomeMail: {
      post: async (notice, to, key) => {
        if (failHandOver) throw new Error("outbox down");
        if (!sent.some((s) => s.key === key)) sent.push({ notice, to, key });
      },
    },
    ...over,
  });
}

beforeEach(async () => {
  await clearAll();
  sent = [];
  failHandOver = false;
  setup();
});

let uploads = 0;
/** A manual reimbursement `by` uploads for `reimburseePersonId`, waiting in submitter review. */
async function uploadFor(reimburseePersonId: number, by: ReceiptPrincipal = ALICE): Promise<string> {
  actAs(by);
  const details = manualDetails({ retailer: `Acme Hardware ${++uploads}` });
  const r = await uploadRead(textFile(), "text/plain", { details, needsReimbursement: true, reimburseePersonId });
  expect(r.state).toBe("submitter_review");
  return r.id;
}

/** Moves the start of the receipt's wait back by `ms`. */
async function waitedFor(receiptId: string, ms: number): Promise<void> {
  await db.receiptAuditLog.updateMany({ where: { receiptId }, data: { changedAt: new Date(Date.now() - ms) } });
}

/** A receipt that was already waiting before any email was owed for one. */
async function alreadyWaiting(reimburseePersonId: number, ms: number): Promise<string> {
  const id = await uploadFor(reimburseePersonId);
  await db.receiptOutcomeNotice.deleteMany({ where: { receiptId: id } });
  await waitedFor(id, ms);
  return id;
}

/** Finance corrects a total the person confirmed, so the receipt goes back to them. */
async function sendBack(id: string): Promise<void> {
  await placeIn({ id }, "validation_failed", { reviewedAt: new Date(), reviewedByUserId: BOB.id });
  actAs(FINANCE);
  await receiptService.edit(id, "finance", { shipping: 5, receiptTotal: 25 });
  await receiptService.resubmit(id, "finance");
  expect(await stateOf(id)).toBe("submitter_review");
}

const DAY = 24 * 60 * 60 * 1000;
const outcomes = () => sent.map((s) => s.notice.outcome);

describeDb("the first email", () => {
  it("goes to the person reimbursed alone, once, when someone else uploads their receipt", async () => {
    const id = await uploadFor(BOB.id);
    expect(sent).toEqual([
      {
        to: "reimbursee",
        key: expect.stringMatching(new RegExp(`^receipt-outcome-${id}-confirmation_requested:\\d+-reimbursee$`)),
        notice: expect.objectContaining({ receiptId: id, outcome: "confirmation_requested", reimburseePersonId: BOB.id, retailer: `Acme Hardware ${uploads}` }),
      },
    ]);
    expect(sent[0].notice.confirmsOnReceipt).toBeUndefined();
    await sweepOutcomeNotices();
    expect(sent).toHaveLength(1);
  });

  it("is not owed to someone confirming their own upload", async () => {
    await uploadFor(ALICE.id);
    expect(await db.receiptOutcomeNotice.count()).toBe(0);
    expect(sent).toEqual([]);
  });

  it("is sent again for the new wait when finance's correction needs a new confirmation", async () => {
    const id = await uploadFor(BOB.id);
    await sendBack(id);
    expect(outcomes()).toEqual(["confirmation_requested", "confirmation_requested"]);
    expect(new Set(sent.map((s) => s.key)).size).toBe(2);
  });

  it("is owed for one's own upload once finance's correction sends it back", async () => {
    const id = await uploadFor(ALICE.id);
    await sendBack(id);
    expect(sent.map((s) => s.notice)).toEqual([expect.objectContaining({ outcome: "confirmation_requested", reimburseePersonId: ALICE.id, confirmsOnReceipt: true })]);
  });

  it("is closed unsent when the person confirms before it is handed over", async () => {
    setup({ outcomeMail: undefined });
    const id = await uploadFor(BOB.id);
    actAs(BOB);
    await confirmAsReimbursee(id);
    setup();
    expect(await sweepOutcomeNotices()).toEqual({ handedOver: 1, failed: 0 });
    expect(sent).toEqual([]);
    expect(await db.receiptOutcomeNotice.findMany()).toEqual([expect.objectContaining({ doneAt: expect.any(Date) })]);
  });

  it("left stuck by a failed hand-over, sends nothing on a Retry after the receipt was rejected", async () => {
    failHandOver = true;
    const id = await uploadFor(BOB.id);
    const [row] = await db.receiptOutcomeNotice.findMany({ where: { receiptId: id } });
    expect(row.firstFailedAt).not.toBeNull();
    failHandOver = false;
    actAs(FINANCE);
    await receiptService.rejectFinancial(id, "not a club purchase");
    sent = [];
    await retryOutcomeNotice(row.id);
    expect(sent).toEqual([]);
  });
});

describeDb("the one-week email", () => {
  it("is sent once, only when the wait has lasted a week", async () => {
    const id = await uploadFor(BOB.id);
    await waitedFor(id, REMIND_AFTER_MS - 60 * 60 * 1000);
    await sweepOutcomeNotices();
    expect(outcomes()).toEqual(["confirmation_requested"]);

    await waitedFor(id, REMIND_AFTER_MS + 1000);
    await sweepOutcomeNotices();
    await sweepOutcomeNotices();
    expect(outcomes()).toEqual(["confirmation_requested", "confirmation_reminder"]);
  });

  it("goes to someone who left their own upload unconfirmed, pointing at the receipt's own page", async () => {
    const id = await uploadFor(ALICE.id);
    await waitedFor(id, 8 * DAY);
    await sweepOutcomeNotices();
    expect(sent.map((s) => s.notice)).toEqual([expect.objectContaining({ receiptId: id, outcome: "confirmation_reminder", confirmsOnReceipt: true })]);
  });

  it.each([
    ["the person confirmed", async (id: string) => { actAs(BOB); await confirmAsReimbursee(id); }],
    ["finance rejected the receipt", async (id: string) => { actAs(FINANCE); await receiptService.rejectFinancial(id, "no"); }],
    ["the uploader discarded it", async (id: string) => { actAs(ALICE); await receiptService.discard(id, "submitter"); }],
  ])("is not sent once %s", async (_why, end) => {
    const id = await uploadFor(BOB.id);
    await waitedFor(id, 8 * DAY);
    await end(id);
    await sweepOutcomeNotices();
    expect(outcomes()).not.toContain("confirmation_reminder");
  });

  it("counts a corrected receipt's week from the correction, then reminds once more", async () => {
    const id = await uploadFor(BOB.id);
    await waitedFor(id, 8 * DAY);
    await sweepOutcomeNotices();
    await sendBack(id);
    await sweepOutcomeNotices();
    expect(outcomes()).toEqual(["confirmation_requested", "confirmation_reminder", "confirmation_requested"]);
    await waitedFor(id, 8 * DAY);
    await sweepOutcomeNotices();
    expect(outcomes().filter((o) => o === "confirmation_reminder")).toHaveLength(2);
  });

  it("two sweeps at once send it once", async () => {
    const id = await uploadFor(BOB.id);
    await waitedFor(id, 8 * DAY);
    await Promise.all([sweepOutcomeNotices(), sweepOutcomeNotices()]);
    expect(outcomes()).toEqual(["confirmation_requested", "confirmation_reminder"]);
    expect(await db.receiptOutcomeNotice.count({ where: { receiptId: id } })).toBe(2);
  });

  it("is not owed to a person with no account, and the Board's count still has the receipt", async () => {
    await alreadyWaiting(NO_ACCOUNT, 8 * DAY);
    await sweepOutcomeNotices();
    expect(await db.receiptOutcomeNotice.count()).toBe(0);
    expect(await receiptService.countToConfirm(500, true)).toBe(1);
  });
});

describeDb("receipts already waiting before these emails existed", () => {
  it("get the one-week email alone", async () => {
    await alreadyWaiting(BOB.id, 30 * DAY);
    const recent = await alreadyWaiting(BOB.id, 2 * DAY);
    sent = [];
    await sweepOutcomeNotices();
    expect(outcomes()).toEqual(["confirmation_reminder"]);

    await waitedFor(recent, 8 * DAY);
    await sweepOutcomeNotices();
    expect(outcomes()).toEqual(["confirmation_reminder", "confirmation_reminder"]);
  });

  it("are emailed at most OUTCOME_CAP a run, longest wait first, and the rest on the next run", async () => {
    const at = (days: number) => new Date(Date.now() - days * DAY);
    const ids = Array.from({ length: OUTCOME_CAP + 1 }, (_, i) => `backlog-${i}`);
    const template = await db.receipt.findUniqueOrThrow({ where: { id: await alreadyWaiting(BOB.id, DAY) } });
    await db.receipt.createMany({
      data: ids.map((id, i) => ({ id, orgId: template.orgId, uploadedByUserId: ALICE.id, uploadedAt: at(100 - i), fileHash: id, mimeType: "text/plain", needsReimbursement: true, reimburseePersonId: BOB.id })),
    });
    await db.receiptDetail.createMany({ data: ids.map((id) => ({ id, orgId: template.orgId })) });
    await placeIn({ id: { in: ids } }, "submitter_review");
    sent = [];

    await sweepOutcomeNotices();
    expect(sent.map((s) => s.notice.receiptId)).toEqual(ids.slice(0, OUTCOME_CAP));
    await sweepOutcomeNotices();
    expect(sent.map((s) => s.notice.receiptId)).toEqual(ids);
  });
});
