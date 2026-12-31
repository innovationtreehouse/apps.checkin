/** The emails asking the person reimbursed to confirm once the expense exists: when each wait owes one, and what stops it. */
import { beforeEach, expect, it, vi } from "vitest";
import { fixture } from "@checkin/receipt-contract-fixtures";
import { db } from "../../db";
import type { OutcomeMail } from "../../contract";
import { REMIND_AFTER_MS, sweepOutcomeNotices } from "../../lib/outcome-notices";
import { receiveCompletedReceipt } from "../../services/intakeService";
import { setReimbursee } from "../../services/signoffService";
import { submitterConfirmations } from "../../services/submitterSeatService";
import { describeDb, placeIn } from "../helpers/db";
import { bindPorts, directory, ORG, principal, seedApproval, seedExpense, seedLineItem, seedSubmitterSeat } from "../helpers/seed";

const UPLOADER = 1;
const REIMBURSEE = 8;
const NO_ACCOUNT = 9;
const FINANCE = principal(3, { isFinance: true });
const DAY = 24 * 60 * 60 * 1000;

const send = vi.fn<OutcomeMail["post"]>();
const sent = () => send.mock.calls.map(([n, to]) => [n.receiptId, n.outcome, to]);
const notices = (expenseId: string) => db.expenseOutcomeNotice.findMany({ where: { expenseId }, orderBy: { id: "asc" } });

beforeEach(() => {
  send.mockReset().mockResolvedValue(undefined);
  bindPorts({ outcomeMail: { post: send }, signoff: directory({ approvers: { 100: [2] }, finance: [3], withAccount: [UPLOADER, REIMBURSEE] }) });
});

/** An open reimbursement of two lines, none of them signed. */
async function waiting(opts: { reimburseePersonId?: number; submittedAt?: Date } = {}): Promise<string> {
  const id = await seedExpense({ state: "owner_approval", needsReimbursement: true, submitterId: UPLOADER, ...opts });
  for (const li of [await seedLineItem(id), await seedLineItem(id)]) await seedApproval(id, li, { budgetOwnerId: 100 });
  return id;
}

describeDb("the first email once the expense exists", () => {
  it("goes to the person finance names, once, though several lines wait", async () => {
    const id = await waiting();
    await setReimbursee(ORG, id, { personId: REIMBURSEE }, FINANCE);
    expect(sent()).toEqual([[id, "confirmation_requested", "reimbursee"]]);
    await sweepOutcomeNotices();
    expect(sent()).toHaveLength(1);
  });

  it("goes to the person named when a confirmation already given is cleared", async () => {
    const id = await waiting();
    for (const { id: li } of await db.expenseLineItem.findMany({ where: { expenseId: id } })) await seedSubmitterSeat(li, UPLOADER);
    await setReimbursee(ORG, id, { personId: REIMBURSEE }, FINANCE);
    expect(sent()).toEqual([[id, "confirmation_requested", "reimbursee"]]);
  });

  it("is owed when an expense arrives unconfirmed, and not when it arrives confirmed", async () => {
    const base = fixture<{ receiptId: string; orgId: string; submitterId: number }>("S2-expense-receipt/all-recognized-gtin");
    bindPorts({ outcomeMail: { post: send }, signoff: directory({ withAccount: [REIMBURSEE] }) });
    const receipt = { ...base, needsReimbursement: true, reimburseePersonId: REIMBURSEE };
    await receiveCompletedReceipt({ ...receipt, receiptId: "R-confirmed", submitterConfirmation: { confirmedByPersonId: REIMBURSEE, confirmedAt: "2026-06-01T11:00:00.000Z" } });
    await receiveCompletedReceipt({ ...receipt, receiptId: "R-unconfirmed" });
    expect(sent()).toEqual([["R-unconfirmed", "confirmation_requested", "reimbursee"]]);
  });
});

describeDb("the one-week email once the expense exists", () => {
  it("is sent once, only when the wait has lasted a week", async () => {
    const early = await waiting({ reimburseePersonId: REIMBURSEE, submittedAt: new Date(Date.now() - REMIND_AFTER_MS + 60 * 60 * 1000) });
    const due = await waiting({ reimburseePersonId: REIMBURSEE, submittedAt: new Date(Date.now() - REMIND_AFTER_MS - 1000) });
    await sweepOutcomeNotices();
    await sweepOutcomeNotices();
    expect(sent()).toEqual([[due, "confirmation_reminder", "reimbursee"]]);
    expect(await notices(early)).toEqual([]);
  });

  it("two sweeps at once owe one reminder under one key", async () => {
    const id = await waiting({ reimburseePersonId: REIMBURSEE, submittedAt: new Date(Date.now() - 8 * DAY) });
    await Promise.all([sweepOutcomeNotices(), sweepOutcomeNotices()]);
    expect(await notices(id)).toHaveLength(1);
    expect(new Set(send.mock.calls.map(([, , key]) => key))).toEqual(new Set([`expense-outcome-${id}-confirmation_reminder:0-reimbursee`]));
  });

  it("is not sent once the person confirms or the expense closes", async () => {
    const old = { reimburseePersonId: REIMBURSEE, submittedAt: new Date(Date.now() - 8 * DAY) };
    const confirmed = await waiting(old);
    await submitterConfirmations.confirm(confirmed, REIMBURSEE, { id: REIMBURSEE, name: "person-8" }, null);
    await placeIn(await waiting(old), "rejected");
    await sweepOutcomeNotices();
    expect(sent()).toEqual([]);
  });

  it("is not owed to a person with no account", async () => {
    const id = await waiting({ reimburseePersonId: NO_ACCOUNT, submittedAt: new Date(Date.now() - 8 * DAY) });
    await sweepOutcomeNotices();
    expect(await notices(id)).toEqual([]);
  });
});
