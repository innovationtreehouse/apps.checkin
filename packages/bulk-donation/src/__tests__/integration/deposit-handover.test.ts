/**
 * Donation hands every completed disbursement's deposit to income: the call
 * after the completion commit with its re-send job, and no call of its own to QuickBooks.
 */
import { it, expect, beforeEach, afterEach, vi } from "vitest";
import { describeDb } from "../helpers/db";
import { db, getPrisma } from "../../db";
import { configureBulkDonation } from "../../runtime";
import type { DepositHandOverFailure, DonationDepositStatus, DonationExpectedDeposit, IncomeDeposits } from "../../contract";
import { makeAccountMapRule, makeFile, makeTransaction, TEST_ORG_ID, TEST_OWNERS } from "../helpers/factories";
import { sendDisbursementEvent } from "../../workflows/disbursement.actor";
import { handOverDeposit, runDonationDepositHandOver } from "../../lib/deposit-handover";

const orgId = TEST_ORG_ID;

class FakeIncome implements IncomeDeposits {
  prod = false;
  expected = new Map<string, DonationExpectedDeposit>();
  statuses = new Map<string, DonationDepositStatus>();
  calls: string[] = [];
  expectFails = false;
  raised: DepositHandOverFailure[][] = [];

  async expectDeposit(_orgId: string, id: string, expected: DonationExpectedDeposit) {
    this.calls.push(`expect:${id}`);
    if (this.expectFails) throw new Error("income is down");
    this.expected.set(id, expected);
    this.statuses.set(id, { state: "waiting" });
    return "recorded";
  }
  async handOverFailing(failures: DepositHandOverFailure[]) {
    this.raised.push(failures);
    return true;
  }
  async depositStatus(_orgId: string, ids: string[]) {
    this.calls.push("status");
    return Object.fromEntries(ids.flatMap((id) => (this.statuses.has(id) ? [[id, this.statuses.get(id)!] as const] : [])));
  }
}

let income: FakeIncome;

function bind() {
  configureBulkDonation({
    auth: { getPrincipal: async () => ({ id: 1, name: "testfinance" }) },
    org: async () => ({ id: orgId, name: "Test Org" }),
    owners: { list: async () => TEST_OWNERS },
    deposits: income,
  });
}

/** A completed disbursement: its gifts and its event, the gift net of its fee. */
async function completed(disbursementId: string, overrides: { date?: string | null; netCents?: number; feeItem?: boolean } = {}) {
  const { date = "2026-09-10", netCents = 950, feeItem = false } = overrides;
  const file = await makeFile(orgId);
  const tx = await makeTransaction(orgId, file.id, { disbursementId, disbursementDate: "2026-09-10", budgetOwnerId: 1 });
  const items = [
    { type: "donation", account: "4000-Donations", accountId: "60", amountCents: netCents, transactionId: tx.transactionId },
    ...(feeItem ? [{ type: "fees", account: "6000-Fees", amountCents: 50, transactionId: tx.transactionId }] : []),
  ];
  const payload = { version: 1, orgId, disbursementId, disbursementDate: date, disbursementFrom: "Benevity", items };
  return db.disbursementEvent.create({ data: { orgId, disbursementId, payload: JSON.stringify(payload) } });
}

/** Complete a disbursement through the workflow, as an upload or owner assignment does. */
async function complete(disbursementId: string) {
  const file = await makeFile(orgId);
  await makeTransaction(orgId, file.id, { disbursementId, disbursementDate: "2026-09-10", budgetOwnerId: 1, donationAmountCents: 1000 });
  await sendDisbursementEvent(orgId, disbursementId, { type: "OWNER_ASSIGNED", allReady: true });
  expect(await db.disbursementEvent.count({ where: { orgId, disbursementId } })).toBe(1);
}

beforeEach(async () => {
  await db.workflowEvent.deleteMany({});
  await db.disbursementEvent.deleteMany({});
  await getPrisma().disbursementSnapshot.deleteMany({});
  await db.disbursementHold.deleteMany({});
  await db.transaction.deleteMany({});
  await db.uploadedFile.deleteMany({});
  await db.accountMap.deleteMany({});
  await makeAccountMapRule(orgId);
  income = new FakeIncome();
  // Donation never reaches QuickBooks: any HTTP call fails the test.
  vi.stubGlobal("fetch", vi.fn(async () => {
    throw new Error("donation called out");
  }));
  bind();
});

afterEach(() => {
  expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

describeDb("hand-over after the completion commit, with its re-send job", () => {
  it("hands a disbursement to income once its completion has committed, with lines by kind and bucket", async () => {
    await complete("TEST-C1");

    expect(income.calls).toEqual(["expect:TEST-C1"]);
    expect(income.expected.get("TEST-C1")).toEqual({
      txnDate: "2026-09-10",
      netCents: 1000,
      bankRole: "BENEVITY_BANK",
      lines: [{ accountId: "60", budgetOwnerId: 1, amountCents: 1000, description: "Benevity donations" }],
      memo: "Benevity disbursement TEST-C1",
    });
  });

  it("a failed call leaves the disbursement completed, and the re-send job hands it over; a repeat sends nothing", async () => {
    income.expectFails = true;
    await complete("TEST-C1");
    expect(income.expected.size).toBe(0);

    income.expectFails = false;
    expect(await runDonationDepositHandOver(orgId)).toEqual({ acknowledged: 0, sent: 1, failed: 0 });
    expect(income.expected.has("TEST-C1")).toBe(true);
    expect(await runDonationDepositHandOver(orgId)).toEqual({ acknowledged: 1, sent: 0, failed: 0 });
  });

  it("a disbursement that never completed is never handed over", async () => {
    await handOverDeposit(orgId, "TEST-NONE");
    expect(income.calls).toEqual([]);
  });

  it("outside prod only TEST- disbursements go over; prod never sends one", async () => {
    await completed("REAL-1");
    await completed("TEST-1");
    await runDonationDepositHandOver(orgId);
    expect([...income.expected.keys()]).toEqual(["TEST-1"]);

    income = new FakeIncome();
    income.prod = true;
    bind();
    await runDonationDepositHandOver(orgId);
    expect([...income.expected.keys()]).toEqual(["REAL-1"]);
  });

  it("raises a stored batch with no date to finance once, however many runs fail it", async () => {
    await completed("TEST-NODATE", { date: null });

    expect(await runDonationDepositHandOver(orgId)).toEqual({ acknowledged: 0, sent: 0, failed: 1 });
    expect(await runDonationDepositHandOver(orgId)).toEqual({ acknowledged: 0, sent: 0, failed: 1 });

    expect(income.raised).toEqual([[{ disbursementId: "TEST-NODATE", reason: "it has no disbursement date" }]]);
    expect(income.expected.size).toBe(0);
  });

  it("raises a batch finished with a fee item, before fees reduced income, and hands over nothing", async () => {
    await completed("TEST-FEE", { feeItem: true });

    await runDonationDepositHandOver(orgId);

    expect(income.raised).toEqual([
      [{ disbursementId: "TEST-FEE", reason: "it was finished before fees came out of income, so its fees have no account to book to" }],
    ]);
    expect(income.expected.size).toBe(0);
  });

  it.each([
    ["zero", 0],
    ["less", -500],
  ])("raises a batch netting to %s, and hands over nothing", async (_net, netCents) => {
    await completed("TEST-NET", { netCents });

    await runDonationDepositHandOver(orgId);

    expect(income.raised).toEqual([[{ disbursementId: "TEST-NET", reason: "it nets to zero or less, so no deposit is due" }]]);
    expect(income.expected.size).toBe(0);
  });

  it("raises income refusing a batch in plain words, and sends the batch once income recovers", async () => {
    await completed("TEST-DOWN");
    income.expectFails = true;

    await runDonationDepositHandOver(orgId);
    expect(income.raised).toEqual([[{ disbursementId: "TEST-DOWN", reason: "income did not take it, and the daily job keeps trying" }]]);

    income.expectFails = false;
    expect(await runDonationDepositHandOver(orgId)).toEqual({ acknowledged: 0, sent: 1, failed: 0 });
    expect(income.raised).toHaveLength(1);
  });

  it("raises a batch finished before its rules named accounts to finance, and hands over nothing", async () => {
    const file = await makeFile(orgId);
    const tx = await makeTransaction(orgId, file.id, { disbursementId: "TEST-OLD", disbursementDate: "2026-09-10", budgetOwnerId: 1 });
    const items = [{ type: "donation", account: "4000-Donations", amountCents: 1000, transactionId: tx.transactionId }];
    const payload = { version: 1, orgId, disbursementId: "TEST-OLD", disbursementDate: "2026-09-10", disbursementFrom: "Benevity", items };
    await db.disbursementEvent.create({ data: { orgId, disbursementId: "TEST-OLD", payload: JSON.stringify(payload) } });

    expect(await runDonationDepositHandOver(orgId)).toEqual({ acknowledged: 0, sent: 0, failed: 1 });
    expect(await runDonationDepositHandOver(orgId)).toEqual({ acknowledged: 0, sent: 0, failed: 1 });

    expect(income.raised).toHaveLength(1);
    expect(income.raised[0]).toEqual([{ disbursementId: "TEST-OLD", reason: expect.stringMatching(/finished before its account rules named QuickBooks accounts/) }]);
    expect(income.expected.size).toBe(0);
  });

  it("returns its counts and raises again next run when the alert is not sent", async () => {
    await completed("TEST-ALERT", { date: null });
    const handOverFailing = vi.spyOn(income, "handOverFailing").mockResolvedValueOnce(false);

    expect(await runDonationDepositHandOver(orgId)).toEqual({ acknowledged: 0, sent: 0, failed: 1 });
    expect(await db.workflowEvent.count({ where: { orgId, disbursementId: "TEST-ALERT", eventType: "DEPOSIT_HANDOVER_RAISED" } })).toBe(0);
    await runDonationDepositHandOver(orgId);

    expect(handOverFailing).toHaveBeenCalledTimes(2);
    expect(income.raised).toHaveLength(1);
  });
});
