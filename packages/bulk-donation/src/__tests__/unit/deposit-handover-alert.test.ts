/**
 * The hand-over job's finance alert: an alert not sent keeps the job's counts; any other error fails the job.
 * A deposit that can't be built goes to finance, never to income.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { IncomeDeposits } from "../../contract";

const recordEvent = vi.hoisted(() => vi.fn());
const deposits = vi.hoisted(() => ({ current: undefined as IncomeDeposits | undefined }));
const stored = vi.hoisted(() => ({ events: [] as { orgId: string; disbursementId: string; payload: string }[] }));

vi.mock("../../db", () => ({
  db: {
    disbursementEvent: {
      findMany: async () => stored.events,
      findFirst: async ({ where }: { where: { disbursementId: string } }) => stored.events.find((e) => e.disbursementId === where.disbursementId) ?? null,
    },
    transaction: { findMany: async () => [{ transactionId: "T1", budgetOwnerId: 1, isOrganizationalLevel: false }] },
    workflowEvent: { findMany: async () => [] },
  },
}));
vi.mock("../../repositories/audit", () => ({ recordEvent }));
vi.mock("../../runtime", () => ({ getIncomeDeposits: () => deposits.current }));

import { handOverDeposit, runDonationDepositHandOver } from "../../lib/deposit-handover";

/** A stored batch of one $10 gift. */
function batch(disbursementId: string, disbursementDate: string | null) {
  const items = [{ type: "donation", account: "", accountId: "60", amountCents: 1000, transactionId: "T1" }];
  return { orgId: "org-1", disbursementId, payload: JSON.stringify({ version: 1, orgId: "org-1", disbursementId, disbursementDate, disbursementFrom: "Benevity", items }) };
}

beforeEach(() => {
  recordEvent.mockReset();
  stored.events = [batch("TEST-1", null)];
});

function income(handOverFailing: IncomeDeposits["handOverFailing"]): IncomeDeposits {
  return { prod: false, expectDeposit: async () => "recorded", depositStatus: async () => ({}), handOverFailing };
}

describe("runDonationDepositHandOver's finance alert", () => {
  it("returns its counts and leaves the failure unraised when the alert is not sent", async () => {
    deposits.current = income(async () => false);
    await expect(runDonationDepositHandOver("org-1")).resolves.toEqual({ acknowledged: 0, sent: 0, failed: 1 });
    expect(recordEvent).not.toHaveBeenCalled();
  });

  it("throws an unexpected alert error, so the step is marked crashed", async () => {
    deposits.current = income(async () => {
      throw new Error("Cannot find module '@/lib/emailRecipients'");
    });
    await expect(runDonationDepositHandOver("org-1")).rejects.toThrow("Cannot find module");
    expect(recordEvent).not.toHaveBeenCalled();
  });
});

describe("a deposit that can't be built", () => {
  const NO_DATE = "it has no disbursement date";

  it("is counted, logged and raised with its reason, and the batches after it still go over", async () => {
    stored.events = [batch("TEST-1", null), { ...batch("TEST-2", null), payload: "{" }, batch("TEST-3", "2026-09-10")];
    const raise = vi.fn(async () => true);
    const expectDeposit = vi.fn(async () => "recorded");
    deposits.current = { ...income(raise), expectDeposit };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(runDonationDepositHandOver("org-1")).resolves.toEqual({ acknowledged: 0, sent: 1, failed: 2 });

    expect(raise).toHaveBeenCalledExactlyOnceWith([
      { disbursementId: "TEST-1", reason: NO_DATE },
      { disbursementId: "TEST-2", reason: "income did not take it, and the daily job keeps trying" },
    ]);
    expect(expectDeposit).toHaveBeenCalledExactlyOnceWith("org-1", "TEST-3", expect.objectContaining({ netCents: 1000 }));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("TEST-1"), NO_DATE);
    warn.mockRestore();
  });

  it("is logged with its reason at completion, and income is never called", async () => {
    const expectDeposit = vi.fn(async () => "recorded");
    deposits.current = { ...income(async () => true), expectDeposit };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await handOverDeposit("org-1", "TEST-1");

    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("TEST-1"), NO_DATE);
    expect(expectDeposit).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
