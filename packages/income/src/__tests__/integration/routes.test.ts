/** The income route factories against a real database: org scope, the acting principal, and each refusal's status. */
import { it, expect, beforeEach, afterEach } from "vitest";
import { QUICKBOOKS_LIST_STALE } from "@checkin/quickbooks";
import { describeDb } from "../helpers/db";
import { db } from "../../db";
import { PayoutReconciliationStatus } from "../../generated/prisma/enums";
import { configureIncome, type IncomeConfig } from "../../runtime";
import { lockReconciliation } from "../../lib/reconcile";
import type { MirrorBalanceTxn, MirrorPayout, PayoutMirror } from "../../contract";
import * as routes from "../../routes";
import { clearAll, ORG_A, ORG_B } from "../helpers/fixtures";

const FINANCE_ID = 501;
const ISSUED = new Date("2026-06-01T00:00:00Z");

const PAYOUTS: MirrorPayout[] = [
  { payoutGid: "gid://shopify/ShopifyPaymentsPayout/1", issuedAt: ISSUED, status: "paid", netCents: 9700, currency: "USD", source: "api" },
  { payoutGid: "gid://shopify/ShopifyPaymentsPayout/2", issuedAt: new Date("2026-01-01T00:00:00Z"), status: "paid", netCents: 500, currency: "USD", source: "api" },
  { payoutGid: "gid://shopify/ShopifyPaymentsPayout/3", issuedAt: ISSUED, status: "in_transit", netCents: 100, currency: "USD", source: "api" },
];
const TXNS: MirrorBalanceTxn[] = [
  { txnGid: "t1", type: "charge", orderGid: "O1", orderName: "#1001", amountCents: 9700, feeCents: 0, netCents: 9700, source: "api" },
];

const mirror: PayoutMirror = {
  paidPayoutsSince: async (from) => PAYOUTS.filter((p) => p.status === "paid" && p.issuedAt >= from),
  payout: async (gid) => PAYOUTS.find((p) => p.payoutGid === gid) ?? null,
  transactions: async (gid) => (gid === PAYOUTS[0].payoutGid ? TXNS : []),
  orderLines: async () => [],
  orderSubtotals: async () => [],
  itemsSeen: async () => [],
};

let org = ORG_A;

function bind(extra: Partial<IncomeConfig> = {}) {
  configureIncome({
    auth: { getPrincipal: async () => ({ id: FINANCE_ID, name: "fin" }) },
    org: async () => ({ id: org, name: "Org" }),
    ...extra,
  });
}

const get = () => new Request("http://test/api/income");
const post = (body: unknown) => new Request("http://test/api/income", { method: "POST", body: JSON.stringify(body) });

async function openRow(orgId: string, payoutGid = "P-open", extra: { qbNote?: string; status?: PayoutReconciliationStatus } = {}) {
  return db.payoutReconciliation.create({
    data: { orgId, source: "shopify", payoutGid, payoutDate: "2026-06-01", payoutNetCents: 9700, status: extra.status ?? "OPEN", kind: "NO_DEPOSIT", qbNote: extra.qbNote ?? null },
  });
}

beforeEach(async () => {
  await clearAll();
  org = ORG_A;
  bind();
});

afterEach(() => configureIncome({}));

describeDb("payouts", () => {
  it("lists nothing while the mirror is unbound, and only paid payouts since the reconcile start once bound", async () => {
    expect((await routes.listPayouts({ req: get(), params: {} })).IncomePayoutView).toEqual([]);
    bind({ mirror, reconcileFrom: new Date("2026-05-01T00:00:00Z") });
    const out = (await routes.listPayouts({ req: get(), params: {} })).IncomePayoutView as MirrorPayout[];
    expect(out.map((p) => p.payoutGid)).toEqual([PAYOUTS[0].payoutGid]);
  });

  it("returns a URL-encoded payout with its transactions and the org's reconciliation row", async () => {
    bind({ mirror });
    const gid = PAYOUTS[0].payoutGid;
    const row = await openRow(ORG_A, gid);
    await openRow(ORG_B, gid);
    const out = await routes.getPayout({ req: get(), params: { gid: encodeURIComponent(gid) } });
    expect(out.IncomePayoutView).toMatchObject({ payoutGid: gid, netCents: 9700 });
    expect(out.IncomeBalanceTxnView).toEqual(TXNS);
    expect(out.PayoutReconciliation).toMatchObject({ id: row.id, orgId: ORG_A });
  });

  it("answers a blank gid with 400, and an unknown payout or an unbound mirror with 404", async () => {
    await expect(routes.getPayout({ req: get(), params: { gid: PAYOUTS[0].payoutGid } })).rejects.toMatchObject({ status: 404 });
    bind({ mirror });
    await expect(routes.getPayout({ req: get(), params: { gid: "" } })).rejects.toMatchObject({ status: 400 });
    await expect(routes.getPayout({ req: get(), params: { gid: "gid://shopify/ShopifyPaymentsPayout/404" } })).rejects.toMatchObject({ status: 404 });
  });
});

describeDb("reconciliation queue", () => {
  it("lists and counts the org's open and noted payouts only", async () => {
    const open = await openRow(ORG_A, "P1");
    const noted = await openRow(ORG_A, "P2", { status: "POSTED", qbNote: "Check the memo" });
    await openRow(ORG_A, "P3", { status: "MATCHED" });
    await openRow(ORG_B, "P4");

    const rows = (await routes.listReconciliation({ req: get(), params: {} })).PayoutReconciliation as { id: number }[];
    expect(rows.map((r) => r.id).sort()).toEqual([open.id, noted.id].sort());
    expect((await routes.countReconciliation({ req: get(), params: {} })).IncomeReconciliationCount).toEqual({ total: 2 });
  });

  it("answers another org's payout with 404 for candidates and resolve", async () => {
    const theirs = await openRow(ORG_B);
    await expect(routes.candidates({ req: get(), params: { id: String(theirs.id) } })).rejects.toMatchObject({ status: 404 });
    await expect(routes.resolve({ req: post({ action: "dismiss", basis: "not_to_book", reason: "dup" }), params: { id: String(theirs.id) } })).rejects.toMatchObject({ status: 404 });
    expect((await db.payoutReconciliation.findUniqueOrThrow({ where: { id: theirs.id } })).status).toBe("OPEN");
  });

  it("answers candidates with 503 while QuickBooks deposits are unbound", async () => {
    const row = await openRow(ORG_A);
    await expect(routes.candidates({ req: get(), params: { id: String(row.id) } })).rejects.toMatchObject({ status: 503 });
  });

  it("dismisses as the principal, audits the reason, and answers a second dismiss with 409", async () => {
    const row = await openRow(ORG_A);
    const out = await routes.resolve({ req: post({ action: "dismiss", basis: "not_to_book", reason: "Refunded in Shopify" }), params: { id: String(row.id) } });
    expect(out.PayoutReconciliation).toMatchObject({ id: row.id, status: "RESOLVED", resolution: "DISMISSED", resolvedByUserId: FINANCE_ID, reason: "Refunded in Shopify" });
    const [entry] = await db.incomeAuditLog.findMany({ where: { orgId: ORG_A, action: "reconciliation.dismissed" } });
    expect(entry).toMatchObject({ actorUserId: FINANCE_ID, actorUsername: "fin", reason: "Refunded in Shopify" });
    expect(JSON.parse(entry.after ?? "{}")).toMatchObject({ basis: "not_to_book" });
    await expect(routes.resolve({ req: post({ action: "dismiss", basis: "not_to_book", reason: "again" }), params: { id: String(row.id) } })).rejects.toMatchObject({ status: 409 });
  });

  it("refuses a retry or book on a payout of the wrong kind with 409", async () => {
    const row = await openRow(ORG_A);
    await expect(routes.resolve({ req: post({ action: "retry" }), params: { id: String(row.id) } })).rejects.toMatchObject({ status: 409 });
    await db.payoutReconciliation.update({ where: { id: row.id }, data: { kind: "DRIFT" } });
    await expect(routes.resolve({ req: post({ action: "book" }), params: { id: String(row.id) } })).rejects.toMatchObject({ status: 409 });
  });
});

describeDb("run", () => {
  it("answers zero counts while the ports are unbound", async () => {
    expect((await routes.run({ req: post({}), params: {} })).IncomeReconciliationCount).toEqual({ status: "unbound", matched: 0, opened: 0, drifted: 0 });
  });

  it("matches a payout when finance runs it, and records no one as having run it", async () => {
    bind({
      mirror,
      reconcileFrom: new Date("2026-05-01T00:00:00Z"),
      booksMap: { accounts: async () => ({ SHOPIFY_BANK: "35" }), classes: async () => new Map<number, string>() },
      deposits: { depositsBetween: async () => [{ id: "D1", txnDate: "2026-06-01", totalCents: 9700, depositToAccount: "35" }] },
    });
    expect((await routes.run({ req: post({}), params: {} })).IncomeReconciliationCount).toMatchObject({ status: "ran", matched: 1 });

    const row = await db.payoutReconciliation.findFirstOrThrow({ where: { orgId: ORG_A } });
    expect(row).toMatchObject({ status: "MATCHED", depositId: "D1", resolvedByUserId: null });
    const entries = await db.incomeAuditLog.findMany();
    expect(entries.map((e) => [e.action, e.actorUserId, e.actorUsername])).toEqual([["reconciliation.matched", null, null]]);
  });

  it("answers 409 while another run holds the lock", async () => {
    bind({
      mirror,
      booksMap: { accounts: async () => ({ SHOPIFY_BANK: "35" }), classes: async () => new Map<number, string>() },
      deposits: { depositsBetween: async () => [] },
    });
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let acquired!: () => void;
    const ready = new Promise<void>((r) => (acquired = r));
    const holder = db.$transaction(async (tx) => {
      await lockReconciliation(tx, ORG_A, true);
      acquired();
      await held;
    });
    await ready;
    await expect(routes.run({ req: post({}), params: {} })).rejects.toMatchObject({ status: 409 });
    release();
    await holder;
  });
});

describeDb("item categories", () => {
  it("answers an item's account while QuickBooks' account list is unbound with 503", async () => {
    await expect(
      routes.setItemCategory({ req: post({ quickBooksAccountId: "400" }), params: { variantId: "42" } }),
    ).rejects.toMatchObject({ status: 503 });
    expect(await db.incomeItemCategory.count()).toBe(0);
  });

  it("refuses an account QuickBooks lists under the wrong type, naming the stale list", async () => {
    bind({ quickBooksAccounts: async () => [{ id: "35", name: "Checking", accountType: "Bank", active: true }] });
    await expect(
      routes.setItemCategory({ req: post({ budgetOwnerId: null, quickBooksAccountId: "35" }), params: { variantId: "42" } }),
    ).rejects.toMatchObject({ status: 400, code: QUICKBOOKS_LIST_STALE });
    expect(await db.incomeItemCategory.count()).toBe(0);
  });

  it("sets an item to general income as the principal, then clears it; clearing again is 404", async () => {
    const set = await routes.setItemCategory({ req: post({ budgetOwnerId: null }), params: { variantId: "42" } });
    expect(set.IncomeItemCategory).toMatchObject({ orgId: ORG_A, variantId: "42", budgetOwnerId: null });
    await routes.clearItemCategory({ req: post({}), params: { variantId: "42" } });
    expect(await db.incomeItemCategory.count()).toBe(0);
    await expect(routes.clearItemCategory({ req: post({}), params: { variantId: "42" } })).rejects.toMatchObject({ status: 404 });
    expect(await db.incomeAuditLog.count({ where: { orgId: ORG_A, actorUserId: FINANCE_ID } })).toBe(2);
  });

  it("refuses a variant id that is not digits", async () => {
    await expect(routes.clearItemCategory({ req: post({}), params: { variantId: "gid://x" } })).rejects.toMatchObject({ status: 400 });
  });
});

describeDb("settings", () => {
  it("reads the defaults for an org with no row", async () => {
    expect((await routes.getSettings({ req: get(), params: {} })).IncomeOrgSettings).toMatchObject({ orgId: ORG_A, maxCreatesPerRun: 25 });
  });

  it("lets finance lower a cap, takes the board to raise one, and refuses anyone else", async () => {
    const finance = routes.updateSettings({ isFinance: true, isBoard: false });
    const out = await finance({ req: post({ maxCreatesPerRun: 10 }), params: {} });
    expect(out.IncomeOrgSettings).toMatchObject({ orgId: ORG_A, maxCreatesPerRun: 10 });
    await expect(finance({ req: post({ maxCreatesPerRun: 20 }), params: {} })).rejects.toMatchObject({ status: 403 });
    await expect(routes.updateSettings({ isFinance: false, isBoard: false })({ req: post({ maxCreatesPerRun: 5 }), params: {} })).rejects.toMatchObject({ status: 403 });
    const board = await routes.updateSettings({ isFinance: false, isBoard: true })({ req: post({ maxCreatesPerRun: 20 }), params: {} });
    expect(board.IncomeOrgSettings).toMatchObject({ maxCreatesPerRun: 20 });
    expect(await db.incomeAuditLog.count({ where: { orgId: ORG_A, action: "settings.updated" } })).toBe(2);
  });
});

describeDb("deposit exclusions", () => {
  it("excludes a deposit as the principal, lists it for the org only, and answers a repeat with 409", async () => {
    const out = await routes.excludeDeposit({ req: post({ qbTxnId: "Q1", reason: "Owner transfer" }), params: {} });
    expect(out.IncomeQbMatchExclusion).toMatchObject({ orgId: ORG_A, qbTxnId: "Q1", excludedByUserId: FINANCE_ID });
    await expect(routes.excludeDeposit({ req: post({ qbTxnId: "Q1", reason: "again" }), params: {} })).rejects.toMatchObject({ status: 409 });

    expect((await routes.listExclusions({ req: get(), params: {} })).IncomeQbMatchExclusion).toEqual([expect.objectContaining({ qbTxnId: "Q1" })]);
    org = ORG_B;
    expect((await routes.listExclusions({ req: get(), params: {} })).IncomeQbMatchExclusion).toEqual([]);
  });

  it("refuses to exclude a deposit a payout is matched to", async () => {
    await db.payoutReconciliation.create({
      data: { orgId: ORG_A, source: "shopify", payoutGid: "P1", payoutDate: "2026-06-01", payoutNetCents: 9700, status: "MATCHED", depositId: "Q9" },
    });
    await expect(routes.excludeDeposit({ req: post({ qbTxnId: "Q9", reason: "mistake" }), params: {} })).rejects.toMatchObject({ status: 409 });
    expect(await db.incomeQbMatchExclusion.count()).toBe(0);
  });
});
