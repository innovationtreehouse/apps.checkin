/**
 * A payout the app tried to book before is looked up in QuickBooks by its key, and the deposit
 * found settles it at the payout's net. The next reconcile run sends the payout to finance when
 * the deposit's total is not that net, unless finance matched the deposit with a reason.
 */
import { afterEach, beforeEach, expect, it } from "vitest";
import { qbKey, type QboDeposit, type QuickBooksClient } from "@checkin/quickbooks";
import { describeDb } from "../helpers/db";
import { clearAll, ORG_A } from "../helpers/fixtures";
import { db } from "../../db";
import { configureIncome } from "../../runtime";
import { expectDeposit } from "../../lib/intake";
import { postPayout } from "../../lib/outbox";
import { toQbDeposit } from "../../lib/qb-deposits";
import { runReconcile } from "../../lib/reconcile";
import { reconciliationService } from "../../services/reconciliationService";

const NET_CENTS = 14_700;
const NOW = new Date("2026-06-30T12:00:00Z");
const finance = { userId: 9 };
let inQuickBooks: QboDeposit[] = [];
/** The one read this path makes: deposits created since the first attempt. */
const client = { createdSince: async () => ({ entries: inQuickBooks, full: false }) } as unknown as QuickBooksClient;

const rowNow = (id: number) => db.payoutReconciliation.findUniqueOrThrow({ where: { id } });

/** A deposit of $147 income expects, not yet booked. */
async function expected() {
  await expectDeposit(ORG_A, "benevity", "D1", {
    txnDate: "2026-06-28", netCents: NET_CENTS, bankRole: "BENEVITY_BANK", memo: "Benevity disbursement D1",
    lines: [{ accountId: "60", budgetOwnerId: null, amountCents: NET_CENTS, description: "Benevity donations" }],
  });
  return db.payoutReconciliation.findFirstOrThrow({ where: { orgId: ORG_A, payoutGid: "D1" } });
}

/** The same deposit after the app tried to book it; QuickBooks holds one with its key at `dollars`. */
async function attempted(dollars: number) {
  const { id } = await expected();
  await db.payoutReconciliation.update({ where: { id }, data: { qbCreateAttemptedAt: new Date("2026-06-29T00:00:00Z") } });
  inQuickBooks = [{ Id: "7001", TxnDate: "2026-06-28", TotalAmt: dollars, DepositToAccountRef: { value: "36" }, PrivateNote: `[checkin:${qbKey("income", "benevity:D1")}]` }];
  return id;
}

async function retryWith(dollars: number) {
  const id = await attempted(dollars);
  await postPayout(ORG_A, id, { closedThrough: "2026-05-31", mayCreate: true }, true);
  return rowNow(id);
}

describeDb("the app's own deposit, found by its key", () => {
  beforeEach(async () => {
    await clearAll();
    inQuickBooks = [];
    configureIncome({
      org: async () => ({ id: ORG_A, name: "A" }),
      booksMap: { accounts: async () => ({ BENEVITY_BANK: "36" }), classes: async () => new Map() },
      deposits: { depositsBetween: async (from, to) => inQuickBooks.filter((d) => d.TxnDate >= from && d.TxnDate <= to).map(toQbDeposit) },
      posting: { client, mirrorNewestWins: true },
    });
  });
  afterEach(() => configureIncome({}));

  it("control: at the payout's net, the payout is posted and reconcile leaves it alone", async () => {
    const row = await retryWith(147);
    expect(row).toMatchObject({ status: "POSTED", depositId: "7001", depositTotalCents: NET_CENTS });
    expect(await runReconcile(ORG_A, NOW)).toMatchObject({ status: "ran", drifted: 0 });
    expect(await rowNow(row.id)).toMatchObject({ status: "POSTED", depositId: "7001" });
  });

  // The saved total is a soft check, so a failure also shows whether reconcile raised the payout.
  it("at another amount, the payout is posted at its net and reconcile sends it to finance", async () => {
    const row = await retryWith(100);
    expect(row).toMatchObject({ status: "POSTED", depositId: "7001" });
    expect.soft(row.depositTotalCents).toBe(NET_CENTS);
    await runReconcile(ORG_A, NOW);
    expect(await rowNow(row.id)).toMatchObject({ status: "OPEN", kind: "DRIFT" });
  });

  it("at another amount, linked during finance's match, reconcile sends the payout to finance", async () => {
    const id = await attempted(100);
    await db.payoutReconciliation.update({ where: { id }, data: { status: "OPEN", kind: "POST_FAILED" } });
    const row = await reconciliationService.matchToDeposit(ORG_A, id, "7001", finance);
    expect(row).toMatchObject({ status: "POSTED", origin: "created", depositId: "7001" });
    expect.soft(row.depositTotalCents).toBe(NET_CENTS);
    await runReconcile(ORG_A, NOW);
    expect(await rowNow(id)).toMatchObject({ status: "OPEN", kind: "DRIFT" });
  });

  it("control: a deposit finance matched at another amount with a reason is left alone", async () => {
    const { id } = await expected();
    await db.payoutReconciliation.update({ where: { id }, data: { status: "OPEN", kind: "NO_DEPOSIT" } });
    inQuickBooks = [{ Id: "H1", TxnDate: "2026-06-28", TotalAmt: 100, DepositToAccountRef: { value: "36" } }];
    expect(await reconciliationService.matchToDeposit(ORG_A, id, "H1", finance, "a fee booked by hand")).toMatchObject({ status: "RESOLVED", depositTotalCents: 10_000 });
    expect(await runReconcile(ORG_A, NOW)).toMatchObject({ status: "ran", drifted: 0 });
    expect(await rowNow(id)).toMatchObject({ status: "RESOLVED", depositId: "H1", depositTotalCents: 10_000 });
  });
});
