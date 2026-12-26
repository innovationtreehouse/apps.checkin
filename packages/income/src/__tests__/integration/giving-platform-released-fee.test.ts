/** A giving-platform batch handed over without a released fee: its net is more than the bank received, so finance matches it by hand. */
import { it, expect, beforeEach, afterEach } from "vitest";
import { describeDb } from "../helpers/db";
import { db } from "../../db";
import { configureIncome } from "../../runtime";
import { expectDeposit } from "../../lib/intake";
import { runReconcile } from "../../lib/reconcile";
import { reconciliationService } from "../../services/reconciliationService";
import { clearAll, newUserId, ORG_A } from "../helpers/fixtures";

const BENEVITY_BANK = "36";
const BATCH_CENTS = 97_000;
const RELEASED_FEE_CENTS = 25_000;
const BANK_DEPOSIT = { id: "D1", txnDate: "2026-06-02", totalCents: BATCH_CENTS - RELEASED_FEE_CENTS, depositToAccount: BENEVITY_BANK };

const batch = () => db.payoutReconciliation.findUniqueOrThrow({ where: { orgId_source_payoutGid: { orgId: ORG_A, source: "benevity", payoutGid: "B1" } } });

beforeEach(async () => {
  await clearAll();
  configureIncome({
    org: async () => ({ id: ORG_A, name: "A" }),
    booksMap: { accounts: async () => ({ BENEVITY_BANK }), classes: async () => new Map<number, string>() },
    deposits: { depositsBetween: async (from, to) => [BANK_DEPOSIT].filter((d) => d.txnDate >= from && d.txnDate <= to) },
  });
});

afterEach(() => configureIncome({}));

describeDb("a giving-platform batch with a released fee", () => {
  it("does not match the bank deposit on its own; finance settles it by hand, with a reason", async () => {
    await expectDeposit(ORG_A, "benevity", "B1", {
      txnDate: "2026-06-01",
      netCents: BATCH_CENTS,
      bankRole: "BENEVITY_BANK",
      lines: [{ accountId: "60", budgetOwnerId: null, amountCents: BATCH_CENTS }],
      memo: "Giving platform batch B1",
    });

    expect(await runReconcile(ORG_A, new Date("2026-06-30T12:00:00Z"))).toMatchObject({ status: "ran", matched: 0, opened: 1 });
    const open = await batch();
    expect(open).toMatchObject({ status: "OPEN", kind: "NO_DEPOSIT", depositId: null });

    const finance = { userId: newUserId() };
    await expect(reconciliationService.matchToDeposit(ORG_A, open.id, BANK_DEPOSIT.id, finance)).rejects.toMatchObject({ status: 400 });
    expect(await batch()).toMatchObject({ status: "OPEN", depositId: null });

    await reconciliationService.matchToDeposit(ORG_A, open.id, BANK_DEPOSIT.id, finance, "Released fee of $250");
    expect(await batch()).toMatchObject({
      status: "RESOLVED",
      resolution: "MANUAL",
      depositId: BANK_DEPOSIT.id,
      depositTotalCents: BANK_DEPOSIT.totalCents,
      resolvedByUserId: finance.userId,
      reason: "Released fee of $250",
    });
  });
});
