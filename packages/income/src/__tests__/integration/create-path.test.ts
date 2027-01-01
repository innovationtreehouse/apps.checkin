import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Pacer, QUICKBOOKS_UNSURE, QuickBooksClient, appKeyOf, qbKey, type QboDeposit } from "@checkin/quickbooks";
import { ServiceError, type FailureReport } from "@checkin/component-kit";
import { describeDb } from "../helpers/db";
import { db } from "../../db";
import { configureIncome, incomeRuntime, type BucketUnusableEvent, type IncomeConfig, type PostCapEvent } from "../../runtime";
import { updateIncomeSettings } from "../../services/settingsService";
import { ATTEMPTED_MATCH_NOTE, ATTEMPTED_NET_NOTE, lockReconciliation, runReconcile } from "../../lib/reconcile";
import { CLOSED_NOTE, drainIncomeOutbox, incomeWaitingToPost, missingRoles, postPayout, runIncomeOrphanSweep } from "../../lib/outbox";
import { backendPid, waitersBehind } from "@checkin/pg-test-harness";
import { quickBooksDepositSource } from "../../lib/qb-deposits";
import { reconciliationService } from "../../services/reconciliationService";
import { itemCategoryService } from "../../services/itemCategoryService";
import { openBucketIssues } from "../../lib/buckets";
import type { MirrorBalanceTxn, MirrorOrderLine, MirrorOrderSubtotal, MirrorPayout, OwnerInfo, PayoutMirror } from "../../contract";
import { clearAll, ORG_A } from "../helpers/fixtures";
import { retryStuckItem, stuckItems } from "../../stuckItems";
import { depositStatus, expectDeposit, type ExpectedDeposit } from "../../lib/intake";
import type { BooksMap, BooksMapRole } from "@checkin/quickbooks";

const NOW = new Date("2026-06-30T12:00:00Z");
/** When the shared setup switches income posting on: before any payout the tests add. */
const ON_AT = new Date("2026-06-30T11:00:00Z");
const BANK = "35";
const SHOPIFY_ROLES: Partial<Record<BooksMapRole, string>> = { SHOPIFY_BANK: BANK, SHOPIFY_CUSTOM_ITEMS: "80", SHOPIFY_CHARGE_REMAINDER: "81", SHOPIFY_FEES: "90", SHOPIFY_ADJUSTMENTS: "91" };
const tokens = { current: async () => "tok" };
const realm = { env: "sandbox" as const, realmId: "123" };

interface PostedLine {
  Amount: number;
  DepositLineDetail: { AccountRef: { value: string }; ClassRef?: { value: string } };
}
interface PostedDeposit {
  TxnDate: string;
  DepositToAccountRef: { value: string };
  Line: PostedLine[];
  PrivateNote: string;
}

/** An in-memory QBO company behind the real QuickBooksClient: windowed Deposit reads and Deposit creates. */
class FakeQbo {
  deposits: QboDeposit[] = [];
  posts: { key: string; body: PostedDeposit }[] = [];
  /** `down`: every create answers 503, as an outage would. */
  mode: "ok" | "reject" | "accept-then-drop" | "closed" | "down" = "ok";
  /** The books closing date Preferences reports. */
  closeDate: string | null = "2026-05-31";
  /** Preferences reads fail. */
  closeDateFails = false;
  /** When QuickBooks created each deposit, by Id. */
  createdAt = new Map<string, number>();
  /** Runs inside a create, before QuickBooks applies it. */
  onCreate: (() => Promise<void>) | null = null;
  /** Runs on each dated deposit read, before QuickBooks answers. */
  onWindowRead: (() => Promise<void>) | null = null;
  /** Keys whose create is refused while every other create succeeds. */
  rejectKeys = new Set<string>();
  private nextId = 1000;

  handle = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { intuit_tid: "tid" } });
    if ((init?.method ?? "GET") === "GET") {
      if (url.searchParams.get("query") === "SELECT * FROM Preferences") {
        if (this.closeDateFails) return json({ Fault: { Error: [{ code: "3100" }] } }, 400);
        return json({ QueryResponse: { Preferences: [{ AccountingInfoPrefs: this.closeDate ? { BookCloseDate: this.closeDate } : {} }] } });
      }
      const since = /MetaData\.CreateTime >= '([^']+)' ORDERBY MetaData\.CreateTime STARTPOSITION (\d+) MAXRESULTS (\d+)/.exec(url.searchParams.get("query") ?? "");
      if (since) {
        const list = this.deposits.filter((d) => (this.createdAt.get(d.Id) ?? 0) >= Date.parse(since[1])).slice(Number(since[2]) - 1, Number(since[2]) - 1 + Number(since[3]));
        return json({ QueryResponse: list.length ? { Deposit: list } : {} });
      }
      const m = /TxnDate >= '(\d{4}-\d{2}-\d{2})' AND TxnDate <= '(\d{4}-\d{2}-\d{2})'/.exec(url.searchParams.get("query") ?? "");
      if (!m) throw new Error(`unexpected query ${url.search}`);
      await this.onWindowRead?.();
      const list = this.deposits.filter((d) => d.TxnDate >= m[1] && d.TxnDate <= m[2]);
      return json({ QueryResponse: list.length ? { Deposit: list } : {} });
    }
    const body = JSON.parse(String(init?.body)) as PostedDeposit;
    this.posts.push({ key: url.searchParams.get("requestid") ?? "", body });
    if (this.mode === "closed") return json({ Fault: { Error: [{ code: "6210" }] } }, 400);
    if (this.mode === "down") return json({ Fault: { Error: [{ code: "3100" }] } }, 503);
    if (this.mode === "reject" || this.rejectKeys.has(url.searchParams.get("requestid") ?? "")) return json({ Fault: { Error: [{ code: "6000" }] } }, 400);
    await this.onCreate?.();
    const Id = String(this.nextId++);
    const cents = body.Line.reduce((s, l) => s + Math.round(l.Amount * 100), 0);
    this.deposits.push({ Id, TxnDate: body.TxnDate, TotalAmt: cents / 100, DepositToAccountRef: body.DepositToAccountRef, PrivateNote: body.PrivateNote });
    this.createdAt.set(Id, Date.now());
    if (this.mode === "accept-then-drop") throw new Error("socket hang up");
    return json({ Deposit: { Id } });
  };

  hand(Id: string, TxnDate: string, cents: number, account = BANK) {
    this.deposits.push({ Id, TxnDate, TotalAmt: cents / 100, DepositToAccountRef: { value: account } });
    this.createdAt.set(Id, Date.now());
  }
}

let qbo: FakeQbo;
let payouts: MirrorPayout[];
let txns: Record<string, MirrorBalanceTxn[]>;
let orderLines: MirrorOrderLine[];
let subtotals: MirrorOrderSubtotal[];
let owners: OwnerInfo[];
let alerts: PostCapEvent[];
let sweepAlerts: { orgId: string; since: Date }[];
let bucketAlerts: BucketUnusableEvent[];
let activeClasses: string[];

const gid = (n: number) => `gid://shopify/ShopifyPaymentsPayout/${n}`;

/** A paid payout of one charge on order `O<n>` with one custom-item line, so the whole charge books at org level on the custom-items account. */
function payout(n: number, day: string, netCents: number): string {
  const g = gid(n);
  payouts.push({ payoutGid: g, issuedAt: new Date(`${day}T00:00:00Z`), status: "paid", netCents, currency: "USD", source: "api" });
  txns[g] = [{ txnGid: `${g}/t`, type: "charge", orderGid: `O${n}`, orderName: `#${n}`, amountCents: netCents, feeCents: 0, netCents, source: "api" }];
  orderLines.push({ orderGid: `O${n}`, variantId: null, title: "Custom", sku: null, quantity: 1, currentQuantity: 1, priceCents: netCents, discountCents: 0 });
  return g;
}

function setPayout(g: string, patch: Partial<MirrorPayout>) {
  payouts = payouts.map((p) => (p.payoutGid === g ? { ...p, ...patch } : p));
}

const mirror: PayoutMirror = {
  paidPayoutsSince: async (from) => payouts.filter((p) => p.status === "paid" && p.issuedAt >= from),
  payout: async (g) => payouts.find((p) => p.payoutGid === g) ?? null,
  transactions: async (g) => txns[g] ?? [],
  orderLines: async (gids) => orderLines.filter((l) => gids.includes(l.orderGid)),
  orderSubtotals: async (gids) => subtotals.filter((o) => gids.includes(o.orderGid)),
  itemsSeen: async () => [],
};

/** Shopify's roles, with each bucket's Class read from the owner directory. */
const shopifyMap: BooksMap = {
  accounts: async () => SHOPIFY_ROLES,
  classes: async () => new Map(owners.flatMap((o) => (o.quickBooksClassId ? [[o.id, o.quickBooksClassId] as const] : []))),
};

function bind(over: Partial<IncomeConfig> = {}) {
  configureIncome({
    mirror,
    deposits: quickBooksDepositSource(tokens, realm),
    owners: { list: async () => owners },
    booksMap: shopifyMap,
    posting: { client: new QuickBooksClient(tokens, realm, new Pacer({ perSecond: 1e6, maxInFlight: 1e6 })), mirrorNewestWins: true, recheckMs: 0 },
    classes: { activeClassIds: async () => activeClasses },
    savedClasses: { activeClassIds: async () => activeClasses },
    alerts: {
      postCapReached: async (e) => void alerts.push(e),
      bucketUnusable: async (e) => bucketAlerts.push(e) > 0,
      sweepIncomplete: async (e) => void sweepAlerts.push(e),
    },
    ...over,
  });
}

/** The one row holding this key; a second row under another source fails the test. */
const rowFor = async (g: string) => {
  const rows = await db.payoutReconciliation.findMany({ where: { orgId: ORG_A, payoutGid: g } });
  expect(rows).toHaveLength(1);
  return rows[0];
};
const drain = (now = NOW) => drainIncomeOutbox(ORG_A, now);
const finance = { userId: 9 };
const resolve = (g: string, req: Parameters<typeof reconciliationService.resolve>[2]) =>
  rowFor(g).then((r) => reconciliationService.resolve(ORG_A, r.id, req, finance));

/** The first connected drain, before any payout: switches income posting on at ON_AT. */
const switchOn = () => drain(ON_AT);

/**
 * A create QuickBooks applied but never answered, on a payout held for finance as POST_FAILED, as
 * one whose drain retry also failed would be. The look for its deposit fails, so the drain itself
 * leaves the payout for its next run.
 */
async function droppedForFinance(g: string) {
  qbo.mode = "accept-then-drop";
  failLookups(503);
  await drain();
  answerLookups();
  const row = await rowFor(g);
  expect(row).toMatchObject({ status: "WAITING", qbCreateAttemptedAt: expect.any(Date), qbTransientFailures: 1 });
  await db.payoutReconciliation.update({ where: { id: row.id }, data: { status: "OPEN", kind: "POST_FAILED", reason: "QBO create Deposit failed: socket hang up" } });
}

/** Answers every created-since read with `status`; every other request reaches the fake company. */
const failLookups = (status: number) =>
  vi.mocked(fetch).mockImplementation(async (input, init) =>
    new URL(String(input)).searchParams.get("query")?.includes("MetaData.CreateTime")
      ? new Response("{}", { status, headers: { "Retry-After": "0" } })
      : qbo.handle(input, init),
  );

/** Every request reaches the fake company again. */
const answerLookups = () => vi.mocked(fetch).mockImplementation(qbo.handle);

beforeEach(async () => {
  await clearAll();
  qbo = new FakeQbo();
  vi.stubGlobal("fetch", vi.fn(qbo.handle));
  payouts = [];
  txns = {};
  orderLines = [];
  subtotals = [];
  owners = [];
  alerts = [];
  sweepAlerts = [];
  bucketAlerts = [];
  activeClasses = ["700"];
  bind();
});

afterEach(() => {
  configureIncome({});
  vi.unstubAllGlobals();
});

describeDb("drainIncomeOutbox — switch-on and the open period", () => {
  it("the first connected drain reconciles, then switches on; a payout it already held goes to finance at once", async () => {
    const p = payout(2, "2026-06-28", 500);
    expect(await drain()).toMatchObject({ post: { posted: 0, queued: 1 } });
    expect(await rowFor(p)).toMatchObject({ status: "OPEN", kind: "NO_DEPOSIT", depositId: null, qbNote: null });
    expect(qbo.posts).toHaveLength(0);
    const { qbPostingOnAt } = await db.incomeOrgSettings.findUniqueOrThrow({ where: { orgId: ORG_A } });
    expect(qbPostingOnAt).toEqual(NOW);

    await drain(new Date("2026-07-01T12:00:00Z"));
    expect((await db.incomeOrgSettings.findUniqueOrThrow({ where: { orgId: ORG_A } })).qbPostingOnAt).toEqual(NOW);
  });

  it("an open-period payout finance has booked by hand is matched, never sent to finance", async () => {
    payout(2, "2026-06-28", 500);
    qbo.hand("H2", "2026-06-28", 500);
    expect(await drain()).toMatchObject({ reconcile: { matched: 1 }, post: { queued: 0 } });
    expect(await rowFor(gid(2))).toMatchObject({ status: "MATCHED", origin: "matched", depositId: "H2" });
  });

  it("a payout first seen after switch-on is created, keyed and dated inside its window", async () => {
    await switchOn();
    const p = payout(2, "2026-06-28", 500);

    expect(await drain()).toMatchObject({ post: { posted: 1 } });
    expect(qbo.posts).toHaveLength(1);
    const { key, body } = qbo.posts[0];
    expect(key).toBe(qbKey("income", p));
    expect(appKeyOf(body)).toBe(key);
    expect(body).toMatchObject({ TxnDate: "2026-06-28", DepositToAccountRef: { value: BANK } });
    const row = await rowFor(p);
    expect(row).toMatchObject({
      status: "POSTED", origin: "created", kind: null, depositTxnDate: "2026-06-28", depositTotalCents: 500, postClaimedAt: null,
    });
    expect(row.qbCreateAttemptedAt).not.toBeNull();
    expect(row.depositId).toBe(qbo.deposits.at(-1)?.Id);
    expect(await db.incomeAuditLog.count({ where: { action: "reconciliation.posted" } })).toBe(1);
  });

  it("a payout in another currency holds as NEEDS_MAPPING, naming it, and posts nothing; one in USD posts", async () => {
    await switchOn();
    const eur = payout(2, "2026-06-28", 500);
    setPayout(eur, { currency: "EUR" });
    const usd = payout(3, "2026-06-28", 700);

    expect(await drain()).toMatchObject({ post: { posted: 1, held: 1 } });
    expect(await rowFor(eur)).toMatchObject({ status: "OPEN", kind: "NEEDS_MAPPING", reason: 'payout currency "EUR" is not USD; only USD payouts can be booked' });
    expect(qbo.posts).toHaveLength(1);
    expect(qbo.posts[0].key).toBe(qbKey("income", usd));
    expect(await rowFor(usd)).toMatchObject({ status: "POSTED", depositTotalCents: 700 });
  });

  it("a payout the mirror delivers weeks late is created, not timed out to finance", async () => {
    await switchOn();
    const p = payout(2, "2026-06-10", 500);
    expect(await drain()).toMatchObject({ post: { posted: 1 } });
    expect(await rowFor(p)).toMatchObject({ status: "POSTED", depositTxnDate: "2026-06-10" });
  });

  it("an open-period payout is never marked attempted, so a later hand booking matches on its own", async () => {
    const p = payout(2, "2026-06-28", 500);
    await drain();
    expect(await rowFor(p)).toMatchObject({ kind: "NO_DEPOSIT", qbCreateAttemptedAt: null });
    qbo.hand("H2", "2026-06-28", 500);
    await drain();
    expect(await rowFor(p)).toMatchObject({ status: "MATCHED", depositId: "H2" });
  });

  it("finance books an open-period payout; it still matches first and is never capped", async () => {
    await updateIncomeSettings(ORG_A, { maxCreateCentsPerRun: 100 }, { userId: 9, isFinance: true, isBoard: false });
    const p = payout(2, "2026-06-28", 500);
    await drain();
    expect(await resolve(p, { action: "book" })).toMatchObject({ status: "POSTED", origin: "created" });
    expect(qbo.posts).toHaveLength(1);
    expect(alerts).toHaveLength(0);
  });

  it("a pre-switch-on payout never counts against the caps", async () => {
    await updateIncomeSettings(ORG_A, { maxCreateCentsPerRun: 1000 }, { userId: 9, isFinance: true, isBoard: false });
    const old = payout(2, "2026-06-26", 5000);
    await drain(ON_AT);
    const fresh = payout(3, "2026-06-28", 400);

    expect(await drain()).toMatchObject({ post: { posted: 1, over_cap: 0, capped: null } });
    expect(await rowFor(old)).toMatchObject({ status: "OPEN", kind: "NO_DEPOSIT" });
    expect(await rowFor(fresh)).toMatchObject({ status: "POSTED" });
    expect(alerts).toHaveLength(0);
  });

  it("book is offered only on NO_DEPOSIT", async () => {
    await switchOn();
    const p = payout(2, "2026-06-28", 500);
    qbo.mode = "reject";
    await drain();
    await expect(resolve(p, { action: "book" })).rejects.toMatchObject({ status: 409 });
  });
});

describeDb("drainIncomeOutbox — oldest first, and what still waits", () => {
  const capAtOne = () => updateIncomeSettings(ORG_A, { maxCreatesPerRun: 1 }, { userId: 9, isFinance: true, isBoard: false });

  it("a capped run posts the oldest payout first, whatever order the payouts arrived in", async () => {
    await switchOn();
    await capAtOne();
    const newer = payout(3, "2026-06-28", 400);
    const older = payout(2, "2026-06-20", 500);

    expect(await drain()).toMatchObject({ post: { posted: 1, capped: "count" } });
    expect(await rowFor(older)).toMatchObject({ status: "POSTED" });
    expect(await rowFor(newer)).toMatchObject({ status: "WAITING" });
  });

  it("lists each WAITING payout first seen after switch-on, ready when first seen; posted, sent-to-finance and pre-switch-on rows are left out", async () => {
    const old = payout(1, "2026-06-26", 300);
    await drain(ON_AT);
    await capAtOne();
    payout(2, "2026-06-20", 500);
    const newer = payout(3, "2026-06-28", 400);
    await drain();
    await db.payoutReconciliation.create({
      data: { orgId: ORG_A, payoutGid: gid(9), payoutDate: "2026-06-10", payoutNetCents: 500, status: "WAITING", createdAt: new Date("2026-06-10T12:00:00Z") },
    });
    const waiting = await rowFor(newer);

    expect(await rowFor(old)).toMatchObject({ status: "OPEN" });
    expect(await incomeWaitingToPost(ORG_A)).toEqual([{ id: String(waiting.id), readyAt: waiting.createdAt }]);
  });

  it("lists nothing while the source is off", async () => {
    await db.payoutReconciliation.create({ data: { orgId: ORG_A, payoutGid: gid(9), payoutDate: "2026-06-10", payoutNetCents: 500, status: "WAITING" } });

    expect(await incomeWaitingToPost(ORG_A)).toEqual([]);
  });
});

describeDb("drainIncomeOutbox — closed books", () => {
  it("with no closing date, nothing dated before switch-on is created; it goes to finance as closed", async () => {
    qbo.closeDate = null;
    await switchOn();
    const before = payout(2, "2026-06-29", 500);
    const onDay = payout(3, "2026-06-30", 400);

    expect(await drain()).toMatchObject({ post: { posted: 1, queued: 1 } });
    expect(await rowFor(before)).toMatchObject({ status: "OPEN", kind: "NO_DEPOSIT", qbNote: CLOSED_NOTE });
    expect(await rowFor(onDay)).toMatchObject({ status: "POSTED" });
  });

  it("a payout the closing date covers is never created, even by finance's book", async () => {
    qbo.closeDate = "2026-06-28";
    await switchOn();
    const p = payout(2, "2026-06-28", 500);

    await drain();
    expect(await rowFor(p)).toMatchObject({ status: "OPEN", kind: "NO_DEPOSIT", qbNote: CLOSED_NOTE });
    expect(await resolve(p, { action: "book" })).toMatchObject({ status: "OPEN", kind: "NO_DEPOSIT", qbNote: CLOSED_NOTE });
    expect(qbo.posts).toHaveLength(0);
  });

  it("a hand booking reconcile matches answers the closed note and leaves the queue", async () => {
    qbo.closeDate = "2026-06-28";
    await switchOn();
    const p = payout(2, "2026-06-28", 500);
    await drain();
    expect(await rowFor(p)).toMatchObject({ kind: "NO_DEPOSIT", qbNote: CLOSED_NOTE, qbCreateAttemptedAt: null });

    qbo.hand("H2", "2026-06-28", 500);
    await drain();
    expect(await rowFor(p)).toMatchObject({ status: "MATCHED", depositId: "H2", qbNote: null, reason: null });
    expect(await reconciliationService.countQueue(ORG_A)).toBe(0);
  });

  it("a match in closed books is still allowed", async () => {
    qbo.closeDate = "2026-06-29";
    await switchOn();
    payout(2, "2026-06-28", 500);
    qbo.hand("H2", "2026-06-28", 500);
    await drain();
    expect(await rowFor(gid(2))).toMatchObject({ status: "MATCHED", depositId: "H2" });
  });

  it("a create QuickBooks refuses as a closed period goes to finance as closed, never POST_FAILED", async () => {
    await switchOn();
    const p = payout(2, "2026-06-28", 500);
    qbo.mode = "closed";

    expect(await drain()).toMatchObject({ post: { posted: 0, failed: 0, queued: 1 } });
    expect(await rowFor(p)).toMatchObject({ status: "OPEN", kind: "NO_DEPOSIT", qbNote: CLOSED_NOTE });
  });

  it("an unreadable closing date creates nothing; matching still runs", async () => {
    await switchOn();
    const p = payout(2, "2026-06-28", 500);
    payout(3, "2026-06-28", 300);
    qbo.hand("H3", "2026-06-28", 300);
    qbo.closeDateFails = true;
    const reports: FailureReport[] = [];
    bind({ onFailure: (r) => void reports.push(r) });
    vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(await drain()).toMatchObject({ reconcile: { matched: 1 }, post: "unreadable" });
    expect(reports).toEqual([{ lane: "deposit-build", kind: "data", status: 400, faultCodes: ["3100"], requestId: "tid", detail: "books closing date" }]);
    expect(await rowFor(p)).toMatchObject({ status: "WAITING" });
    expect(qbo.posts).toHaveLength(0);
  });

  it("book answers 503 when the closing date can't be read, and 409 with no closing date and no switch-on", async () => {
    const p = payout(2, "2026-06-28", 500);
    await runReconcile(ORG_A, new Date("2026-07-10T12:00:00Z"));
    expect(await rowFor(p)).toMatchObject({ kind: "NO_DEPOSIT" });

    qbo.closeDateFails = true;
    await expect(resolve(p, { action: "book" })).rejects.toMatchObject({ status: 503 });
    qbo.closeDateFails = false;
    qbo.closeDate = null;
    await expect(resolve(p, { action: "book" })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("no books closing date") });
    expect(qbo.posts).toHaveLength(0);
  });

  it("with no closing date, the drain and finance's book close the same day", async () => {
    qbo.closeDate = null;
    await switchOn();
    const p = payout(2, "2026-06-29", 500);

    await drain();
    expect(await rowFor(p)).toMatchObject({ status: "OPEN", kind: "NO_DEPOSIT", qbNote: CLOSED_NOTE });
    expect(await resolve(p, { action: "book" })).toMatchObject({ status: "OPEN", kind: "NO_DEPOSIT", qbNote: CLOSED_NOTE });
    expect(qbo.posts).toHaveLength(0);
  });
});

describeDb("postPayout — claim, lookup and settle", () => {
  beforeEach(switchOn);

  const claimAt = (g: string, at: Date) =>
    db.payoutReconciliation.update({ where: { orgId_source_payoutGid: { orgId: ORG_A, source: "shopify", payoutGid: g } }, data: { postClaimedAt: at } });

  it("a fresh claim keeps the drain and reconcile off the payout; a stale one is taken over", async () => {
    const p = payout(2, "2026-06-28", 500);
    await runReconcile(ORG_A, NOW);
    await claimAt(p, new Date());
    qbo.hand("H2", "2026-06-28", 500);

    expect(await drain()).toMatchObject({ reconcile: { matched: 0 }, post: { waiting: 1 } });
    expect(await rowFor(p)).toMatchObject({ status: "WAITING" });

    await claimAt(p, new Date(Date.now() - 11 * 60_000));
    await drain();
    expect(await rowFor(p)).toMatchObject({ status: "MATCHED", depositId: "H2", postClaimedAt: null });
  });

  it("finance's match and dismiss refuse a payout being posted", async () => {
    const p = payout(2, "2026-06-28", 500);
    qbo.mode = "reject";
    await drain();
    await claimAt(p, new Date());
    await expect(resolve(p, { action: "dismiss", basis: "not_to_book", reason: "dup" })).rejects.toMatchObject({ status: 409 });
  });

  it("a retry on an attempted payout finds its own deposit by key even after finance re-dated it", async () => {
    const p = payout(2, "2026-06-28", 500);
    await droppedForFinance(p);
    expect(await rowFor(p)).toMatchObject({ kind: "POST_FAILED" });
    const own = qbo.deposits.at(-1);
    if (!own) throw new Error("no deposit");
    own.TxnDate = "2026-08-15";
    qbo.mode = "ok";

    expect(await resolve(p, { action: "retry" })).toMatchObject({ status: "POSTED", origin: "created", depositId: own.Id, depositTxnDate: "2026-08-15" });
    expect(qbo.posts).toHaveLength(1);
  });

  it("an own deposit another payout holds goes to finance with a note; nothing is created", async () => {
    const p = payout(2, "2026-06-28", 500);
    await droppedForFinance(p);
    const own = qbo.deposits.at(-1)?.Id;
    const other = await db.payoutReconciliation.create({
      data: { orgId: ORG_A, payoutGid: gid(3), payoutDate: "2026-06-20", payoutNetCents: 999, status: "RESOLVED", depositId: own },
    });
    qbo.mode = "ok";

    expect(await resolve(p, { action: "retry" })).toMatchObject({
      status: "OPEN", kind: "AMBIGUOUS_DEPOSIT", qbNote: `app entry ${own} is held by payout ${other.id}`,
    });
    expect(qbo.posts).toHaveLength(1);
  });

  it("a full page of new deposits means the app may have booked it: finance's queue, nothing created", async () => {
    const p = payout(2, "2026-06-28", 500);
    qbo.mode = "reject";
    await drain();
    qbo.mode = "ok";
    for (let i = 0; i < 10_000; i++) qbo.hand(`N${i}`, "2026-01-01", 1, "99");

    expect(await resolve(p, { action: "retry" })).toMatchObject({ status: "OPEN", kind: "AMBIGUOUS_DEPOSIT", qbNote: expect.stringContaining("may already have booked") });
    expect(qbo.posts).toHaveLength(1);
  });

  it("a post that loses its claim after creating leaves finance a note to void the entry", async () => {
    const p = payout(2, "2026-06-28", 500);
    qbo.onCreate = async () => void (await claimAt(p, new Date(Date.now() + 1000)));

    expect(await drain()).toMatchObject({ post: { failed: 1, posted: 0 } });
    const created = qbo.deposits.at(-1)?.Id;
    expect(await rowFor(p)).toMatchObject({ status: "WAITING", depositId: null, qbNote: `app entry ${created} may need voiding: its post lost the payout to another` });
    expect(await db.incomeAuditLog.count({ where: { action: "reconciliation.lost_claim" } })).toBe(1);
  });

  it("a refused create whose post lost its claim reports nothing", async () => {
    const p = payout(2, "2026-06-28", 500);
    const reports: FailureReport[] = [];
    bind({ onFailure: (r) => void reports.push(r) });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    qbo.mode = "reject";
    // Another post takes the payout over once this one holds the claim.
    qbo.onWindowRead = async () => void (await db.payoutReconciliation.updateMany({
      where: { orgId: ORG_A, source: "shopify", payoutGid: p, postClaimedAt: { not: null } },
      data: { postClaimedAt: new Date(Date.now() + 60_000) },
    }));

    await drain();

    expect(reports).toEqual([]);
    expect(await rowFor(p)).not.toMatchObject({ kind: "POST_FAILED" });
  });

  it("finance's dismiss takes over a stalled post; its late create leaves a note that keeps the payout in the queue", async () => {
    const p = payout(2, "2026-06-28", 500);
    qbo.mode = "reject";
    await drain();
    qbo.mode = "ok";
    qbo.onCreate = async () => {
      // The post has stalled past its claim when finance dismisses.
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 11 * 60_000 });
      try {
        await resolve(p, { action: "dismiss", basis: "booked_by_hand", reason: "booked by hand" });
      } finally {
        vi.useRealTimers();
      }
    };

    await resolve(p, { action: "retry" });
    const created = qbo.deposits.at(-1)?.Id;
    expect(await rowFor(p)).toMatchObject({
      status: "RESOLVED", resolution: "DISMISSED", reason: "booked by hand", depositId: null,
      qbNote: `app entry ${created} may need voiding: its post lost the payout to another`,
    });
    expect((await reconciliationService.listQueue(ORG_A)).map((r) => r.payoutGid)).toEqual([p]);
    expect(await reconciliationService.countQueue(ORG_A)).toBe(1);

    await expect(resolve(p, { action: "clear_note", reason: " " })).rejects.toMatchObject({ status: 400 });
    expect(await resolve(p, { action: "clear_note", reason: "voided in QuickBooks" })).toMatchObject({ status: "RESOLVED", qbNote: null });
    expect(await db.incomeAuditLog.findFirstOrThrow({ where: { action: "reconciliation.note_cleared" } })).toMatchObject({ reason: "voided in QuickBooks", actorUserId: 9 });
    expect(await reconciliationService.countQueue(ORG_A)).toBe(0);
    await expect(resolve(p, { action: "clear_note", reason: "again" })).rejects.toMatchObject({ status: 409 });
  });

  it("a deposit another payout settles onto first goes to finance with a note, never throws", async () => {
    const p = payout(2, "2026-06-28", 500);
    qbo.mode = "reject";
    await drain();
    qbo.mode = "ok";
    qbo.hand("H2", "2026-06-28", 500);
    let reads = 0;
    let other = 0;
    // The second dated read is the post's own, after findOrCreate matched H2 and before it settles.
    qbo.onWindowRead = async () => {
      if (++reads !== 2) return;
      other = (await db.payoutReconciliation.create({
        data: { orgId: ORG_A, payoutGid: gid(9), payoutDate: "2026-06-28", payoutNetCents: 500, status: "RESOLVED", depositId: "H2" },
      })).id;
    };

    expect(await resolve(p, { action: "retry" })).toMatchObject({
      status: "OPEN", kind: "AMBIGUOUS_DEPOSIT", depositId: null, postClaimedAt: null, qbNote: `deposit H2 is already held by payout ${other}`,
    });
    expect(qbo.posts).toHaveLength(1);

    // Past its window, reconcile never turns it back into a bookable NO_DEPOSIT.
    await runReconcile(ORG_A, new Date("2026-07-20T12:00:00Z"));
    expect(await rowFor(p)).toMatchObject({ kind: "AMBIGUOUS_DEPOSIT", qbNote: `deposit H2 is already held by payout ${other}` });
  });

  it("an own deposit that carries a second app key is never taken as the payout's own", async () => {
    const p = payout(2, "2026-06-28", 500);
    await droppedForFinance(p);
    const own = qbo.deposits.at(-1);
    if (!own) throw new Error("no deposit");
    own.PrivateNote = `${own.PrivateNote} [checkin:${qbKey("income", gid(7))}]`;
    own.TxnDate = "2026-08-15";
    qbo.mode = "ok";

    expect(await resolve(p, { action: "retry" })).toMatchObject({
      status: "OPEN", kind: "AMBIGUOUS_DEPOSIT", depositId: null, qbNote: `the app may already have booked this payout: deposit ${own.Id} carries more than one app key`,
    });
    expect(qbo.posts).toHaveLength(1);
  });

  it("a retry that fails again saves its error on the payout and audits it", async () => {
    const p = payout(2, "2026-06-28", 500);
    qbo.mode = "reject";
    await drain();
    await db.payoutReconciliation.update({ where: { id: (await rowFor(p)).id }, data: { reason: null } });

    await resolve(p, { action: "retry" });
    expect(await rowFor(p)).toMatchObject({ kind: "POST_FAILED", reason: "QuickBooks refused: code 6000 (request tid)" });
    expect(await db.incomeAuditLog.count({ where: { action: "reconciliation.post_failed" } })).toBe(2);
  });

  it("a warning about another stray app entry survives a failed retry and a later post", async () => {
    const p = payout(2, "2026-06-28", 500);
    qbo.mode = "reject";
    await drain();
    const warning = "app entry 999 is not linked; void or link it";
    await db.payoutReconciliation.update({ where: { orgId_source_payoutGid: { orgId: ORG_A, source: "shopify", payoutGid: p } }, data: { qbNote: warning } });

    await resolve(p, { action: "retry" });
    expect(await rowFor(p)).toMatchObject({ kind: "POST_FAILED", qbNote: warning });
    qbo.mode = "ok";
    expect(await resolve(p, { action: "retry" })).toMatchObject({ status: "POSTED", qbNote: warning });
  });

  it("an attempted payout is never matched by amount in reconcile; finance's match looks up first", async () => {
    const p = payout(2, "2026-06-28", 500);
    qbo.mode = "reject";
    await drain();
    qbo.mode = "ok";
    qbo.hand("H2", "2026-06-28", 500);

    await drain();
    expect(await rowFor(p)).toMatchObject({ status: "OPEN", kind: "AMBIGUOUS_DEPOSIT", depositId: null, qbNote: ATTEMPTED_MATCH_NOTE });
    expect(await resolve(p, { action: "match", depositId: "H2" })).toMatchObject({ status: "RESOLVED", depositId: "H2", qbNote: null });
  });

  it("a drifted app-created payout can be dismissed; the lookup never re-links the drifted deposit", async () => {
    const p = payout(2, "2026-06-28", 500);
    await drain();
    expect(await rowFor(p)).toMatchObject({ status: "POSTED" });
    setPayout(p, { netCents: 450 });
    await drain();
    expect(await rowFor(p)).toMatchObject({ status: "OPEN", kind: "DRIFT", depositId: null });

    expect(await resolve(p, { action: "dismiss", basis: "booked_by_hand", reason: "refund netted by hand" })).toMatchObject({ status: "RESOLVED", resolution: "DISMISSED", depositId: null });
  });

  it("finance's dismiss on an attempted payout links the app's own deposit instead", async () => {
    const p = payout(2, "2026-06-28", 500);
    await droppedForFinance(p);
    const own = qbo.deposits.at(-1);
    if (!own) throw new Error("no deposit");
    own.TxnDate = "2026-08-15";
    qbo.mode = "ok";

    const row = await resolve(p, { action: "dismiss", basis: "booked_by_hand", reason: "booked elsewhere" });
    expect(row).toMatchObject({ status: "POSTED", origin: "created", depositId: own.Id, resolution: "AUTO", qbNote: expect.stringContaining("not applied") });
    expect(await db.incomeAuditLog.count({ where: { action: "reconciliation.dismissed" } })).toBe(0);
  });

  it("finance's match on an attempted payout answers 503 when the lookup can't read QuickBooks", async () => {
    const p = payout(2, "2026-06-28", 500);
    qbo.mode = "reject";
    await drain();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 400 })));
    await expect(resolve(p, { action: "match", depositId: "H9" })).rejects.toMatchObject({ status: 503 });
  });

  it("dismiss on a payout never attempted needs no lookup", async () => {
    const p = payout(2, "2026-06-10", 500);
    await runReconcile(ORG_A, NOW);
    await db.payoutReconciliation.update({ where: { orgId_source_payoutGid: { orgId: ORG_A, source: "shopify", payoutGid: p } }, data: { status: "OPEN", kind: "NO_DEPOSIT" } });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 400 })));
    expect(await resolve(p, { action: "dismiss", basis: "not_to_book", reason: "refunded" })).toMatchObject({ status: "RESOLVED", resolution: "DISMISSED" });
  });
});

describeDb("runIncomeOrphanSweep", () => {
  beforeEach(switchOn);

  it("notes an app-keyed deposit its payout does not hold, once, and leaves linked ones alone", async () => {
    const linked = payout(2, "2026-06-28", 500);
    const stray = payout(3, "2026-06-28", 300);
    await drain();
    expect(await rowFor(linked)).toMatchObject({ status: "POSTED" });
    const strayEntry = (await rowFor(stray)).depositId;
    await db.payoutReconciliation.update({
      where: { orgId_source_payoutGid: { orgId: ORG_A, source: "shopify", payoutGid: stray } },
      data: { status: "OPEN", kind: "DRIFT", depositId: null, origin: null },
    });

    expect(await runIncomeOrphanSweep(ORG_A, new Date())).toMatchObject({ status: "ran", read: 2, flagged: 1, full: false });
    expect(await rowFor(stray)).toMatchObject({ qbNote: `app entry ${strayEntry} is not linked; void or link it` });
    expect((await rowFor(linked)).qbNote).toBeNull();
    expect(await runIncomeOrphanSweep(ORG_A, new Date())).toMatchObject({ flagged: 0 });
    expect(sweepAlerts).toHaveLength(0);
  });

  /** A posted payout whose row no longer holds the deposit the app created for it. */
  async function unlinked(): Promise<{ g: string; entry: string }> {
    const g = payout(3, "2026-06-28", 300);
    await drain();
    const entry = (await rowFor(g)).depositId;
    if (!entry) throw new Error("not posted");
    await db.payoutReconciliation.update({
      where: { orgId_source_payoutGid: { orgId: ORG_A, source: "shopify", payoutGid: g } },
      data: { status: "OPEN", kind: "DRIFT", depositId: null, origin: null },
    });
    return { g, entry };
  }

  it("does not note again an entry whose note finance cleared", async () => {
    const { g, entry } = await unlinked();
    expect(await runIncomeOrphanSweep(ORG_A, new Date())).toMatchObject({ flagged: 1 });
    await resolve(g, { action: "clear_note", reason: "voiding it" });
    const cleared = await db.incomeAuditLog.findFirstOrThrow({ where: { action: "reconciliation.note_cleared" } });
    expect(JSON.parse(cleared.after ?? "{}")).toMatchObject({ answeredEntries: [`Deposit:${entry}`] });

    expect(await runIncomeOrphanSweep(ORG_A, new Date())).toMatchObject({ flagged: 0 });
    expect((await rowFor(g)).qbNote).toBeNull();
  });

  it("does not note again an entry on a drift finance dismissed", async () => {
    const { g } = await unlinked();
    expect(await runIncomeOrphanSweep(ORG_A, new Date())).toMatchObject({ flagged: 1 });
    expect(await resolve(g, { action: "dismiss", basis: "booked_by_hand", reason: "booked by hand" })).toMatchObject({ resolution: "DISMISSED", qbNote: null });

    expect(await runIncomeOrphanSweep(ORG_A, new Date())).toMatchObject({ flagged: 0 });
    expect((await rowFor(g)).qbNote).toBeNull();
  });

  it("does not note an entry whose lost-claim warning finance cleared", async () => {
    const { g, entry } = await unlinked();
    await db.payoutReconciliation.update({
      where: { orgId_source_payoutGid: { orgId: ORG_A, source: "shopify", payoutGid: g } },
      data: { qbNote: `app entry ${entry} may need voiding: its post lost the payout to another` },
    });
    await resolve(g, { action: "clear_note", reason: "voided" });

    expect(await runIncomeOrphanSweep(ORG_A, new Date())).toMatchObject({ flagged: 0 });
    expect((await rowFor(g)).qbNote).toBeNull();
  });

  it("does not note an entry finance excluded from matching", async () => {
    const { g, entry } = await unlinked();
    await db.incomeQbMatchExclusion.create({ data: { orgId: ORG_A, qbTxnId: entry, reason: "void", excludedByUserId: 9 } });

    expect(await runIncomeOrphanSweep(ORG_A, new Date())).toMatchObject({ flagged: 0 });
    expect((await rowFor(g)).qbNote).toBeNull();
  });

  it("does not note a voided entry, which keeps its memo at a zero total", async () => {
    const { g, entry } = await unlinked();
    const voided = qbo.deposits.find((d) => d.Id === entry);
    if (!voided) throw new Error("no deposit");
    voided.TotalAmt = 0;

    expect(await runIncomeOrphanSweep(ORG_A, new Date())).toMatchObject({ flagged: 0 });
    expect((await rowFor(g)).qbNote).toBeNull();
  });

  it("a link finance commits while the sweep waits on the lock wins", async () => {
    const { g, entry } = await unlinked();
    let release = () => {};
    const released = new Promise<void>((r) => (release = r));
    let locked = () => {};
    const isLocked = new Promise<void>((r) => (locked = r));
    const link = db.$transaction(
      async (tx) => {
        await lockReconciliation(tx, ORG_A, true);
        locked();
        await released;
        await tx.payoutReconciliation.update({
          where: { orgId_source_payoutGid: { orgId: ORG_A, source: "shopify", payoutGid: g } },
          data: { status: "RESOLVED", kind: null, depositId: entry },
        });
      },
      { timeout: 30_000 },
    );
    await isLocked;
    const sweep = runIncomeOrphanSweep(ORG_A, new Date());
    await new Promise((r) => setTimeout(r, 300));
    release();
    await link;

    expect(await sweep).toMatchObject({ flagged: 0 });
    expect(await rowFor(g)).toMatchObject({ depositId: entry, qbNote: null });
  });

  it("checks every app key an entry carries", async () => {
    const a = payout(2, "2026-06-28", 500);
    const b = payout(3, "2026-06-28", 300);
    await drain();
    const aEntry = (await rowFor(a)).depositId;
    const entry = qbo.deposits.find((d) => d.Id === aEntry);
    if (!entry) throw new Error("no deposit");
    entry.PrivateNote = `${entry.PrivateNote} [checkin:${qbKey("income", b)}]`;

    expect(await runIncomeOrphanSweep(ORG_A, new Date())).toMatchObject({ flagged: 1 });
    expect(await rowFor(b)).toMatchObject({ status: "POSTED", qbNote: `app entry ${aEntry} is not linked; void or link it` });
    expect((await rowFor(a)).qbNote).toBeNull();
  });

  it("alerts finance when the read reaches its cap", async () => {
    payout(2, "2026-06-28", 500);
    await drain();
    for (let i = 0; i < 10_000; i++) qbo.hand(`N${i}`, "2026-01-01", 1, "99");
    expect(await runIncomeOrphanSweep(ORG_A, new Date())).toMatchObject({ full: true });
    expect(sweepAlerts).toEqual([expect.objectContaining({ orgId: ORG_A })]);
  });

  it("answers unbound, never throws, while the host has not configured income", async () => {
    incomeRuntime.reset();
    expect(await runIncomeOrphanSweep(ORG_A, new Date())).toEqual({ status: "unbound" });
  });

  it("reads nothing when no payout was attempted in the last 30 days", async () => {
    expect(await runIncomeOrphanSweep(ORG_A, new Date())).toEqual({ status: "ran", read: 0, flagged: 0, full: false });
  });
});

describeDb("drainIncomeOutbox — every findOrCreate outcome", () => {
  beforeEach(switchOn);

  it("found by amount (finance retry): a hand entry booked after a failed create links, nothing more is posted", async () => {
    const p = payout(2, "2026-06-28", 500);
    qbo.mode = "reject";
    await drain();
    qbo.mode = "ok";
    qbo.hand("H2", "2026-06-29", 500);

    const row = await rowFor(p);
    expect(await reconciliationService.resolve(ORG_A, row.id, { action: "retry" }, { userId: 9 })).toMatchObject({
      status: "MATCHED", origin: "matched", depositId: "H2",
    });
    expect(qbo.posts).toHaveLength(1);
  });

  it("found by key (finance retry): a create QuickBooks accepted is recorded as the app's own", async () => {
    const p = payout(2, "2026-06-28", 500);
    await droppedForFinance(p);
    qbo.mode = "ok";

    const row = await rowFor(p);
    expect(await reconciliationService.resolve(ORG_A, row.id, { action: "retry" }, { userId: 9 })).toMatchObject({
      status: "POSTED", origin: "created", depositId: qbo.deposits.at(-1)?.Id,
    });
    expect(qbo.posts).toHaveLength(1);
  });

  it("a hand entry of the same amount and date into another account is not a match", async () => {
    const p = payout(2, "2026-06-28", 500);
    qbo.hand("OTHER", "2026-06-28", 500, "36");

    expect(await runReconcile(ORG_A, NOW)).toMatchObject({ matched: 0 });
    expect(await rowFor(p)).toMatchObject({ status: "WAITING", depositId: null });
    await drain();
    expect(await rowFor(p)).toMatchObject({ status: "POSTED", origin: "created" });
    expect((await rowFor(p)).depositId).not.toBe("OTHER");
  });

  it("ambiguous: two fitting hand entries go to finance's queue, nothing is posted", async () => {
    const p = payout(2, "2026-06-28", 500);
    qbo.hand("A", "2026-06-28", 500);
    qbo.hand("B", "2026-06-29", 500);
    await drain();
    expect(await rowFor(p)).toMatchObject({ status: "OPEN", kind: "AMBIGUOUS_DEPOSIT", depositId: null });
    expect(qbo.posts).toHaveLength(0);
  });

  it("hands a refused create to the on-failure port with its fault codes and request id", async () => {
    const p = payout(2, "2026-06-28", 500);
    const reports: FailureReport[] = [];
    bind({ onFailure: (r) => void reports.push(r) });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    qbo.mode = "reject";

    await drain();

    expect(reports).toEqual([{ lane: "deposit-build", kind: "data", faultCodes: ["6000"], requestId: "tid", detail: `payout reconciliation ${(await rowFor(p)).id}` }]);
  });

  it("failed: a refused create opens POST_FAILED; later runs leave it, finance's retry posts it with the same key", async () => {
    const p = payout(2, "2026-06-28", 500);
    qbo.mode = "reject";
    expect(await drain()).toMatchObject({ post: { failed: 1 } });
    expect(await rowFor(p)).toMatchObject({ status: "OPEN", kind: "POST_FAILED", depositId: null, reason: "QuickBooks refused: code 6000 (request tid)" });
    const failed = await db.incomeAuditLog.findFirstOrThrow({ where: { action: "reconciliation.post_failed" } });
    expect(failed.reason).toContain("400");

    qbo.mode = "ok";
    await drain();
    expect(await rowFor(p)).toMatchObject({ status: "OPEN", kind: "POST_FAILED" });
    expect(qbo.posts).toHaveLength(1);

    await reconciliationService.resolve(ORG_A, (await rowFor(p)).id, { action: "retry" }, { userId: 9 });
    expect(await rowFor(p)).toMatchObject({ status: "POSTED", origin: "created", kind: null });
    expect(qbo.posts.map((x) => x.key)).toEqual([qbKey("income", p), qbKey("income", p)]);
  });

  it("is idempotent on the payout: repeated runs post once", async () => {
    payout(2, "2026-06-28", 500);
    await drain();
    await drain();
    await drain();
    expect(qbo.posts).toHaveLength(1);
  });

  it("caps the number of creates per run and alerts finance when the cap stops it", async () => {
    for (let n = 10; n < 40; n++) payout(n, "2026-06-28", 100 + n);
    expect(await drain()).toMatchObject({ post: { posted: 25, capped: "count" } });
    expect(alerts).toEqual([expect.objectContaining({ orgId: ORG_A, cap: "count", created: 25, remaining: 5 })]);
    expect(await drain()).toMatchObject({ post: { posted: 5, capped: null } });
    expect(alerts).toHaveLength(1);
  });

  it("caps the cents created per run at the org setting", async () => {
    await updateIncomeSettings(ORG_A, { maxCreateCentsPerRun: 1000 }, { userId: 9, isFinance: true, isBoard: false });
    payout(2, "2026-06-27", 500);
    payout(3, "2026-06-28", 400);
    payout(4, "2026-06-29", 300);
    expect(await drain()).toMatchObject({ post: { posted: 2, capped: "cents" } });
    expect(alerts).toEqual([expect.objectContaining({ cap: "cents", created: 2, createdCents: 900, remaining: 1 })]);
    expect(await rowFor(gid(4))).toMatchObject({ status: "WAITING" });
  });

  it("parks a single payout over the cents cap for finance and alerts, without stalling the rest", async () => {
    await updateIncomeSettings(ORG_A, { maxCreateCentsPerRun: 1000 }, { userId: 9, isFinance: true, isBoard: false });
    const big = payout(2, "2026-06-27", 5000);
    const small = payout(3, "2026-06-28", 400);
    expect(await drain()).toMatchObject({ post: { posted: 1, over_cap: 1 } });
    expect(await rowFor(big)).toMatchObject({ status: "OPEN", kind: "OVER_CAP", depositId: null });
    expect(await rowFor(small)).toMatchObject({ status: "POSTED" });
    expect(alerts).toEqual([expect.objectContaining({ cap: "cents" })]);

    await drain();
    expect(qbo.posts).toHaveLength(1);
    await reconciliationService.resolve(ORG_A, (await rowFor(big)).id, { action: "retry" }, { userId: 9 });
    expect(await rowFor(big)).toMatchObject({ status: "POSTED", origin: "created" });
  });

  it("failures do not use up the cap", async () => {
    await updateIncomeSettings(ORG_A, { maxCreatesPerRun: 2 }, { userId: 9, isFinance: true, isBoard: false });
    qbo.mode = "reject";
    for (let n = 10; n < 15; n++) payout(n, "2026-06-28", 100 + n);
    expect(await drain()).toMatchObject({ post: { failed: 5, capped: null } });
    expect(alerts).toHaveLength(0);
  });

  it("never posts a payout seen before switch-on once it is older than its match window", async () => {
    const p = payout(2, "2026-06-10", 500);
    await db.payoutReconciliation.create({
      data: { orgId: ORG_A, payoutGid: p, payoutDate: "2026-06-10", payoutNetCents: 500, status: "WAITING", createdAt: new Date("2026-06-10T12:00:00Z") },
    });
    bind({ reconcileFrom: new Date("2026-06-20T00:00:00Z") });
    await drain();
    expect(await rowFor(p)).toMatchObject({ status: "WAITING" });
    expect(qbo.posts).toHaveLength(0);
  });

  it("a deposit dated a day before the payout is found, not created again", async () => {
    const p = payout(2, "2026-06-28", 500);
    qbo.hand("EARLY", "2026-06-27", 500);
    await drain();
    expect(await rowFor(p)).toMatchObject({ status: "MATCHED", origin: "matched", depositId: "EARLY" });
    expect(qbo.posts).toHaveLength(0);
  });

  it("a deposit dated more than the grace before the payout is not its match", async () => {
    const p = payout(2, "2026-06-28", 500);
    qbo.hand("TOO_EARLY", "2026-06-25", 500);
    await drain();
    expect(await rowFor(p)).toMatchObject({ status: "POSTED", origin: "created" });
  });

  it.each([
    ["the full grace before the payout", "2026-06-26"],
    ["the last day of the window", "2026-07-05"],
  ])("a deposit dated %s is found, not created again", async (_, day) => {
    const p = payout(2, "2026-06-28", 500);
    qbo.hand("EDGE", day, 500);
    await drain();
    expect(await rowFor(p)).toMatchObject({ status: "MATCHED", origin: "matched", depositId: "EDGE" });
    expect(qbo.posts).toHaveLength(0);
  });

  it("a deposit dated a day past the window is not its match", async () => {
    const p = payout(2, "2026-06-28", 500);
    qbo.hand("TOO_LATE", "2026-07-06", 500);
    await drain();
    expect(await rowFor(p)).toMatchObject({ status: "POSTED", origin: "created" });
    expect((await rowFor(p)).depositId).not.toBe("TOO_LATE");
  });

  it("a hand deposit another payout holds is never found for a second payout of the same amount; it is created", async () => {
    const first = payout(2, "2026-06-28", 500);
    qbo.hand("HELD", "2026-06-28", 500);
    await drain();
    expect(await rowFor(first)).toMatchObject({ status: "MATCHED", depositId: "HELD" });

    const second = payout(3, "2026-06-28", 500);
    await drain();
    expect(await rowFor(second)).toMatchObject({ status: "POSTED", origin: "created", qbNote: null });
    expect((await rowFor(second)).depositId).not.toBe("HELD");
    expect(await rowFor(first)).toMatchObject({ status: "MATCHED", depositId: "HELD" });
    expect(qbo.posts).toHaveLength(1);
  });
});

describeDb("drainIncomeOutbox — replay after a crash", () => {
  beforeEach(switchOn);

  it("QuickBooks accepted but the answer was lost: the same run finds it by key and posts the payout, with one create", async () => {
    const p = payout(2, "2026-06-28", 500);
    qbo.mode = "accept-then-drop";
    expect(await drain()).toMatchObject({ post: { posted: 1, waiting: 0, failed: 0 } });
    expect(await rowFor(p)).toMatchObject({
      status: "POSTED", origin: "created", depositId: qbo.deposits.at(-1)?.Id, depositTotalCents: 500, qbTransientFailures: 0, postClaimedAt: null,
    });
    expect(qbo.posts).toHaveLength(1);
  });

  it("a deposit QuickBooks shows only on the second look is posted in the same run, with one create", async () => {
    const p = payout(2, "2026-06-28", 500);
    qbo.mode = "accept-then-drop";
    let looks = 0;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const isLook = new URL(String(input)).searchParams.get("query")?.includes("MetaData.CreateTime");
      return isLook && ++looks === 1 ? new Response(JSON.stringify({ QueryResponse: {} }), { status: 200 }) : qbo.handle(input, init);
    });

    expect(await drain()).toMatchObject({ post: { posted: 1, waiting: 0, failed: 0 } });
    expect(looks).toBe(2);
    expect(await rowFor(p)).toMatchObject({ status: "POSTED", origin: "created", depositId: qbo.deposits.at(-1)?.Id });
    expect(qbo.posts).toHaveLength(1);
  });

  it("finance's retry whose answer is lost finds the deposit by key and posts the payout, with one more create", async () => {
    const p = payout(2, "2026-06-28", 500);
    qbo.mode = "reject";
    await drain();
    qbo.mode = "accept-then-drop";

    expect(await resolve(p, { action: "retry" })).toMatchObject({ status: "POSTED", origin: "created", depositId: qbo.deposits.at(-1)?.Id });
    expect(qbo.posts).toHaveLength(2);
    expect(qbo.deposits).toHaveLength(1);
  });

  it("QuickBooks accepted but the answer was lost: the next run finds it by key and posts nothing", async () => {
    const p = payout(2, "2026-06-28", 500);
    qbo.mode = "accept-then-drop";
    failLookups(503);
    expect(await drain()).toMatchObject({ post: { waiting: 1, failed: 0 } });
    expect(await rowFor(p)).toMatchObject({ status: "WAITING", kind: null, qbTransientFailures: 1, postClaimedAt: null });

    answerLookups();
    qbo.mode = "ok";
    await drain();
    expect(await rowFor(p)).toMatchObject({ status: "POSTED", origin: "created", depositId: qbo.deposits.at(-1)?.Id, qbTransientFailures: 0 });
    expect(qbo.posts).toHaveLength(1);
  });

  it("the answer was lost and two deposits carry the payout's key: finance decides, and nothing more is booked", async () => {
    const p = payout(2, "2026-06-28", 500);
    qbo.mode = "accept-then-drop";
    qbo.onCreate = async () => {
      qbo.deposits.push({ Id: "7001", TxnDate: "2026-06-28", TotalAmt: 5, DepositToAccountRef: { value: BANK }, PrivateNote: `[checkin:${qbKey("income", p)}]` });
      qbo.createdAt.set("7001", Date.now());
    };

    expect(await drain()).toMatchObject({ post: { posted: 0, queued: 1 } });
    expect(await rowFor(p)).toMatchObject({
      status: "OPEN", kind: "AMBIGUOUS_DEPOSIT", depositId: null, postClaimedAt: null,
      qbNote: expect.stringContaining("the app may already have booked this payout"),
    });
    expect(qbo.posts).toHaveLength(1);
  });

  it("the answer was lost and another payout already holds the deposit: finance decides, and nothing more is booked", async () => {
    const p = payout(2, "2026-06-28", 500);
    qbo.mode = "accept-then-drop";
    let holder: { id: number } | null = null;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const own = qbo.deposits.at(-1);
      if (!holder && own && new URL(String(input)).searchParams.get("query")?.includes("MetaData.CreateTime")) {
        holder = await db.payoutReconciliation.create({
          data: { orgId: ORG_A, payoutGid: gid(3), payoutDate: "2026-06-20", payoutNetCents: 999, status: "RESOLVED", depositId: own.Id },
        });
      }
      return qbo.handle(input, init);
    });

    expect(await drain()).toMatchObject({ post: { posted: 0, queued: 1 } });
    const { id } = await rowFor(gid(3));
    expect(await rowFor(p)).toMatchObject({
      status: "OPEN", kind: "AMBIGUOUS_DEPOSIT", depositId: null, postClaimedAt: null, qbNote: `app entry ${qbo.deposits.at(-1)?.Id} is held by payout ${id}`,
    });
    expect(qbo.posts).toHaveLength(1);
  });

  it("the outcome was never recorded: a row still WAITING is found by key, never booked twice", async () => {
    const p = payout(2, "2026-06-28", 500);
    await drain();
    const created = (await rowFor(p)).depositId;
    await db.payoutReconciliation.update({
      where: { orgId_source_payoutGid: { orgId: ORG_A, source: "shopify", payoutGid: p } },
      data: { status: "WAITING", origin: null, depositId: null, depositTxnDate: null, depositTotalCents: null },
    });

    await drain();
    expect(await rowFor(p)).toMatchObject({ status: "POSTED", origin: "created", depositId: created });
    expect(qbo.posts).toHaveLength(1);
  });

  it("the app's own deposit is never hand-matched to another payout of the same amount", async () => {
    const p2 = payout(2, "2026-06-28", 500);
    await drain();
    await db.payoutReconciliation.delete({ where: { orgId_source_payoutGid: { orgId: ORG_A, source: "shopify", payoutGid: p2 } } });
    setPayout(p2, { status: "in_transit" });
    const p3 = payout(3, "2026-06-28", 500);

    await drain();
    // A fitting deposit that carries another payout's key goes to finance, never matched or created.
    expect(await rowFor(p3)).toMatchObject({ status: "OPEN", kind: "AMBIGUOUS_DEPOSIT", depositId: null, origin: null });
    expect(qbo.posts).toHaveLength(1);
    expect(await db.incomeAuditLog.count({ where: { action: "reconciliation.matched" } })).toBe(0);
  });
});

describeDb("postPayout — a deposit finance voided", () => {
  beforeEach(switchOn);

  /** An attempted payout whose create landed but never settled: QuickBooks holds its keyed deposit. */
  const landed = async () => {
    const g = payout(2, "2026-06-28", 500);
    await droppedForFinance(g);
    expect(await rowFor(g)).toMatchObject({ kind: "POST_FAILED" });
    qbo.mode = "ok";
    const first = qbo.deposits.at(-1);
    if (!first) throw new Error("no deposit");
    return { g, first };
  };
  /** QuickBooks keeps a voided entry's memo, at a zero total. */
  const voidEntry = (entry: QboDeposit) => void (entry.TotalAmt = 0);
  const secondKeyedEntry = (entry: QboDeposit) => {
    const copy = { ...entry, Id: "7001" };
    qbo.deposits.push(copy);
    qbo.createdAt.set(copy.Id, Date.now());
    return copy;
  };

  it("finance's retry books a replacement when the only keyed deposit was voided, and never links the voided one", async () => {
    const { g, first } = await landed();
    voidEntry(first);

    const row = await resolve(g, { action: "retry" });

    expect(qbo.posts).toHaveLength(2);
    const replacement = qbo.deposits.at(-1);
    expect(replacement?.Id).not.toBe(first.Id);
    expect(row).toMatchObject({ status: "POSTED", origin: "created", depositId: replacement?.Id });
  });

  it("finance's dismiss links the live deposit when one of two keyed deposits was voided", async () => {
    const { g, first } = await landed();
    const live = secondKeyedEntry(first);
    voidEntry(first);

    expect(await resolve(g, { action: "dismiss", basis: "booked_by_hand", reason: "booked elsewhere" })).toMatchObject({ status: "POSTED", origin: "created", depositId: live.Id });
    expect(qbo.posts).toHaveLength(1);
  });

  it("finance's dismiss is refused while two live deposits carry the payout's key", async () => {
    const { g, first } = await landed();
    secondKeyedEntry(first);

    await expect(resolve(g, { action: "dismiss", basis: "booked_by_hand", reason: "booked elsewhere" })).rejects.toMatchObject({ status: 409 });
  });

  it("finance's dismiss applies when the payout's only keyed deposit was voided", async () => {
    const { g, first } = await landed();
    voidEntry(first);

    expect(await resolve(g, { action: "dismiss", basis: "booked_by_hand", reason: "booked elsewhere" })).toMatchObject({ status: "RESOLVED", resolution: "DISMISSED", depositId: null });
  });
});

describeDb("drainIncomeOutbox — deposit lines", () => {
  beforeEach(switchOn);

  function orderPayout(n: number) {
    const g = payout(n, "2026-06-28", 0);
    // Charge 10000 over two lines (6000 mapped, 4000 unmapped), fee 320; a 150 adjustment.
    txns[g] = [
      { txnGid: `${g}/c`, type: "charge", orderGid: "O9", orderName: "#9", amountCents: 10000, feeCents: 320, netCents: 9680, source: "api" },
      { txnGid: `${g}/a`, type: "adjustment", orderGid: null, orderName: null, amountCents: 150, feeCents: 0, netCents: 150, source: "api" },
    ];
    setPayout(g, { netCents: 9830 });
    orderLines.push(
      { orderGid: "O9", variantId: "V1", title: "Camp", sku: null, quantity: 2, currentQuantity: 2, priceCents: 3000, discountCents: 0 },
      { orderGid: "O9", variantId: "V2", title: "Shirt", sku: null, quantity: 1, currentQuantity: 1, priceCents: 4000, discountCents: 0 },
    );
    return g;
  }

  it("splits each charge by order line to its item's account and bucket's Class; general income, fees and adjustments book at org level; sums to net", async () => {
    const g = orderPayout(2);
    owners = [{ id: 7, name: "Camp", archivedAt: null, quickBooksClassId: "700" }];
    await db.incomeItemCategory.create({ data: { orgId: ORG_A, variantId: "V1", budgetOwnerId: 7, quickBooksAccountId: "82" } });
    await db.incomeItemCategory.create({ data: { orgId: ORG_A, variantId: "V2", budgetOwnerId: null, quickBooksAccountId: "83" } });

    await drain();
    expect(await rowFor(g)).toMatchObject({ status: "POSTED", depositTotalCents: 9830 });
    const lines = qbo.posts[0].body.Line.map((l) => ({
      cents: Math.round(l.Amount * 100),
      account: l.DepositLineDetail.AccountRef.value,
      cls: l.DepositLineDetail.ClassRef?.value,
    }));
    expect(lines).toEqual(
      expect.arrayContaining([
        { cents: 6000, account: "82", cls: "700" },
        { cents: 4000, account: "83", cls: undefined },
        { cents: -320, account: "90", cls: undefined },
        { cents: 150, account: "91", cls: undefined },
      ]),
    );
    expect(lines).toHaveLength(4);
    expect(lines.reduce((s, l) => s + l.cents, 0)).toBe(9830);
  });

  it("splits a refund to the lines that lost units, never by line amount; sums to net", async () => {
    const g = payout(2, "2026-06-28", 0);
    // Charge 10000 over two lines; one of the two Camp units refunded for 3000.
    txns[g] = [
      { txnGid: `${g}/c`, type: "charge", orderGid: "O9", orderName: "#9", amountCents: 10000, feeCents: 320, netCents: 9680, source: "api" },
      { txnGid: `${g}/r`, type: "refund", orderGid: "O9", orderName: "#9", amountCents: -3000, feeCents: 0, netCents: -3000, source: "api" },
    ];
    setPayout(g, { netCents: 6680 });
    orderLines.push(
      { orderGid: "O9", variantId: "V1", title: "Camp", sku: null, quantity: 2, currentQuantity: 1, priceCents: 3000, discountCents: 0 },
      { orderGid: "O9", variantId: "V2", title: "Shirt", sku: null, quantity: 1, currentQuantity: 1, priceCents: 4000, discountCents: 0 },
    );
    owners = [{ id: 7, name: "Camp", archivedAt: null, quickBooksClassId: "700" }];
    await db.incomeItemCategory.create({ data: { orgId: ORG_A, variantId: "V1", budgetOwnerId: 7, quickBooksAccountId: "82" } });
    await db.incomeItemCategory.create({ data: { orgId: ORG_A, variantId: "V2", budgetOwnerId: null, quickBooksAccountId: "83" } });

    await drain();
    expect(await rowFor(g)).toMatchObject({ status: "POSTED", depositTotalCents: 6680 });
    const lines = qbo.posts[0].body.Line.map((l) => ({
      cents: Math.round(l.Amount * 100),
      account: l.DepositLineDetail.AccountRef.value,
      cls: l.DepositLineDetail.ClassRef?.value,
    }));
    expect(lines).toEqual(
      expect.arrayContaining([
        { cents: 3000, account: "82", cls: "700" },
        { cents: 4000, account: "83", cls: undefined },
        { cents: -320, account: "90", cls: undefined },
      ]),
    );
    expect(lines).toHaveLength(3);
  });

  it("hands a deposit that cannot be built to the on-failure port", async () => {
    const g = orderPayout(2);
    owners = [{ id: 7, name: "Camp", archivedAt: null, quickBooksClassId: "700" }];
    await db.incomeItemCategory.create({ data: { orgId: ORG_A, variantId: "V1", budgetOwnerId: 7, quickBooksAccountId: "82" } });
    await db.incomeItemCategory.create({ data: { orgId: ORG_A, variantId: "V2", budgetOwnerId: null, quickBooksAccountId: "83" } });
    let lists = 0;
    const reports: FailureReport[] = [];
    bind({
      owners: {
        list: async () => {
          // The bucket check reads the owners first; the deposit build's read is the one that fails.
          if (++lists > 1) throw new ServiceError(429, "busy");
          return owners;
        },
      },
      onFailure: (r) => void reports.push(r),
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});

    await drain();
    expect(reports).toEqual([{ lane: "deposit-build", kind: "system", status: 429, detail: `payout reconciliation ${(await rowFor(g)).id}` }]);
  });

  const camp = { id: 7, name: "Camp", archivedAt: null, quickBooksClassId: "700" };
  const general = () => db.incomeItemCategory.create({ data: { orgId: ORG_A, variantId: "V2", budgetOwnerId: null, quickBooksAccountId: "82" } });

  it("an undecided item holds the payout as NEEDS_MAPPING; it never becomes NO_DEPOSIT, and deciding releases it on the next run", async () => {
    const g = orderPayout(2);
    owners = [camp];
    await db.incomeItemCategory.create({ data: { orgId: ORG_A, variantId: "V1", budgetOwnerId: 7, quickBooksAccountId: "82" } });

    expect(await drain()).toMatchObject({ post: { held: 1, posted: 0 } });
    expect(await rowFor(g)).toMatchObject({ status: "OPEN", kind: "NEEDS_MAPPING", reason: "undecided items: V2" });

    // Long past the match window, a held payout stays held.
    const late = new Date("2026-07-20T12:00:00Z");
    await drain(late);
    await runReconcile(ORG_A, late);
    expect(await rowFor(g)).toMatchObject({ status: "OPEN", kind: "NEEDS_MAPPING" });
    expect(qbo.posts).toHaveLength(0);
    expect(await db.incomeAuditLog.count({ where: { action: "reconciliation.needs_mapping" } })).toBe(1);

    await itemCategoryService.setCategory(ORG_A, "V2", null, { userId: 1 }, "82");
    expect(await drain(late)).toMatchObject({ post: { posted: 1, held: 0 } });
    expect(await rowFor(g)).toMatchObject({ status: "POSTED", kind: null, reason: null, depositTotalCents: 9830 });
  });

  it("an item with a bucket choice but no account holds the payout; picking the account releases it", async () => {
    const g = orderPayout(2);
    owners = [camp];
    await db.incomeItemCategory.create({ data: { orgId: ORG_A, variantId: "V1", budgetOwnerId: 7 } });
    await general();

    expect(await drain()).toMatchObject({ post: { held: 1, posted: 0 } });
    expect(await rowFor(g)).toMatchObject({ status: "OPEN", kind: "NEEDS_MAPPING", reason: "undecided items: V1" });

    await itemCategoryService.setCategory(ORG_A, "V1", 7, { userId: 1 }, "84");
    expect(await drain()).toMatchObject({ post: { posted: 1, held: 0 } });
    const accounts = qbo.posts[0].body.Line.map((l) => l.DepositLineDetail.AccountRef.value);
    expect(accounts).toEqual(expect.arrayContaining(["84", "82"]));
  });

  it("a custom item holds the payout while Shopify: custom items has no account", async () => {
    bind({ booksMap: { ...shopifyMap, accounts: async () => ({ ...SHOPIFY_ROLES, SHOPIFY_CUSTOM_ITEMS: undefined }) } });
    const g = payout(3, "2026-06-28", 500);

    expect(await drain()).toMatchObject({ post: { held: 1, posted: 0 } });
    expect(await rowFor(g)).toMatchObject({ kind: "NEEDS_MAPPING", reason: "custom items: no account picked for Shopify: custom items" });

    bind();
    expect(await drain()).toMatchObject({ post: { posted: 1 } });
    expect(qbo.posts[0].body.Line.map((l) => l.DepositLineDetail.AccountRef.value)).toEqual(["80"]);
  });

  it("a decision made before an item's first sale is honoured on its first payout", async () => {
    await itemCategoryService.setCategory(ORG_A, "V1", null, { userId: 1 }, "82");
    await itemCategoryService.setCategory(ORG_A, "V2", null, { userId: 1 }, "82");

    const g = orderPayout(2);

    expect(await drain()).toMatchObject({ post: { posted: 1, held: 0 } });
    expect(await rowFor(g)).toMatchObject({ status: "POSTED", reason: null });
  });

  it("an item marked general income books without a Class and is not held", async () => {
    const g = orderPayout(2);
    await db.incomeItemCategory.create({ data: { orgId: ORG_A, variantId: "V1", budgetOwnerId: null, quickBooksAccountId: "82" } });
    await general();

    expect(await drain()).toMatchObject({ post: { posted: 1, held: 0 } });
    expect(await rowFor(g)).toMatchObject({ status: "POSTED" });
    expect(qbo.posts[0].body.Line.every((l) => l.DepositLineDetail.ClassRef === undefined)).toBe(true);
  });

  it("a held payout finance books by hand is matched", async () => {
    const g = orderPayout(2);
    await drain();
    expect(await rowFor(g)).toMatchObject({ kind: "NEEDS_MAPPING" });

    qbo.hand("H2", "2026-06-28", 9830);
    await drain();
    expect(await rowFor(g)).toMatchObject({ status: "MATCHED", depositId: "H2" });
    expect(qbo.posts).toHaveLength(0);
  });

  it.each([
    ["archived", { ...camp, archivedAt: new Date("2026-01-01") }, ["700"], "is archived"],
    ["without a Class", { ...camp, quickBooksClassId: null }, ["700"], "has no QuickBooks Class"],
    ["whose Class is inactive", camp, [], "has a QuickBooks Class that is not active"],
    ["missing from the directory", null, ["700"], "is not in the bucket list"],
  ])("a bucket %s alerts once before any payout, marks its items, holds its payouts, and releases once restored", async (_label, owner, active, issue) => {
    owners = owner ? [owner] : [];
    activeClasses = active;
    await db.incomeItemCategory.create({ data: { orgId: ORG_A, variantId: "V1", budgetOwnerId: 7, quickBooksAccountId: "82" } });
    await general();

    await drain();
    expect(bucketAlerts).toEqual([{ orgId: ORG_A, budgetOwnerId: 7, bucketName: owner?.name ?? null, issue, itemCount: 1 }]);
    const items = await itemCategoryService.listItems(ORG_A);
    expect(items.find((i) => i.variantId === "V1")).toMatchObject({ decision: "bucket", bucketIssue: issue });
    expect(items.find((i) => i.variantId === "V2")).toMatchObject({ decision: "general", bucketIssue: null });

    const g = orderPayout(2);
    await drain();
    expect(bucketAlerts).toHaveLength(1);
    expect(await rowFor(g)).toMatchObject({ status: "OPEN", kind: "NEEDS_MAPPING", reason: `bucket 7 ${issue}` });
    expect(qbo.posts).toHaveLength(0);

    owners = [camp];
    activeClasses = ["700"];
    await drain();
    expect(await rowFor(g)).toMatchObject({ status: "POSTED" });
    expect((await itemCategoryService.listItems(ORG_A)).find((i) => i.variantId === "V1")?.bucketIssue).toBeNull();

    // Breaking again after a restore alerts again.
    activeClasses = [];
    await drain();
    expect(bucketAlerts).toHaveLength(2);
  });

  it("a held payout seen before switch-on stays held, then goes to finance once its items are decided", async () => {
    await clearAll();
    const g = orderPayout(2);
    expect(await drain()).toMatchObject({ post: { held: 1 } });
    expect(await rowFor(g)).toMatchObject({ status: "OPEN", kind: "NEEDS_MAPPING" });
    await expect(resolve(g, { action: "book" })).rejects.toMatchObject({ status: 409 });

    await general();
    await db.incomeItemCategory.create({ data: { orgId: ORG_A, variantId: "V1", budgetOwnerId: null, quickBooksAccountId: "82" } });
    await drain(new Date("2026-06-30T13:00:00Z"));
    expect(await rowFor(g)).toMatchObject({ status: "OPEN", kind: "NO_DEPOSIT", qbNote: null });
    expect(qbo.posts).toHaveLength(0);
  });

  const LATE = new Date("2026-07-20T12:00:00Z");
  const withoutLines = (g: string) => {
    const lines = orderLines;
    orderLines = [];
    return { g, restore: () => void (orderLines = lines) };
  };
  const withoutOrder = (n: number) => {
    const g = payout(n, "2026-06-28", 500);
    txns[g] = [{ ...txns[g][0], orderGid: null, orderName: null }];
    orderLines = [];
    return g;
  };

  it("a charge whose order has no lines holds, stays held past the window, and books once the lines arrive", async () => {
    const { g, restore } = withoutLines(payout(2, "2026-06-28", 500));
    expect(await drain()).toMatchObject({ post: { held: 1, posted: 0 } });
    expect(await rowFor(g)).toMatchObject({ status: "OPEN", kind: "NEEDS_MAPPING", reason: "orders with no lines: O2" });

    await drain(LATE);
    await runReconcile(ORG_A, LATE);
    expect(await rowFor(g)).toMatchObject({ status: "OPEN", kind: "NEEDS_MAPPING" });
    expect(qbo.posts).toHaveLength(0);
    expect(await db.incomeAuditLog.count({ where: { action: "reconciliation.needs_mapping" } })).toBe(1);

    restore();
    expect(await drain(LATE)).toMatchObject({ post: { posted: 1, held: 0 } });
    expect(await rowFor(g)).toMatchObject({ status: "POSTED", kind: null, reason: null, depositTotalCents: 500 });
  });

  it("a charge whose order lost a line holds, and books once the line arrives", async () => {
    const g = payout(2, "2026-06-28", 500);
    orderLines = [{ ...orderLines[0], priceCents: 300 }];
    subtotals = [{ orderGid: "O2", subtotalCents: 500 }];
    expect(await drain()).toMatchObject({ post: { held: 1, posted: 0 } });
    expect(await rowFor(g)).toMatchObject({ status: "OPEN", kind: "NEEDS_MAPPING", reason: "orders with missing lines: O2" });
    expect(qbo.posts).toHaveLength(0);

    orderLines.push({ ...orderLines[0], priceCents: 200 });
    expect(await drain()).toMatchObject({ post: { posted: 1, held: 0 } });
    expect(await rowFor(g)).toMatchObject({ status: "POSTED", reason: null });
  });

  it("lines that arrive with an undecided item move the hold's reason to that item", async () => {
    const g = orderPayout(2);
    const { restore } = withoutLines(g);
    await drain();
    expect(await rowFor(g)).toMatchObject({ reason: "orders with no lines: O9" });

    restore();
    await drain();
    expect(await rowFor(g)).toMatchObject({ kind: "NEEDS_MAPPING", reason: "undecided items: V1, V2" });
    expect(qbo.posts).toHaveLength(0);
  });

  it("a charge with no order holds past the window and book refuses it", async () => {
    const g = withoutOrder(2);
    const reason = `transactions with no order: ${g}/t`;
    expect(await drain()).toMatchObject({ post: { held: 1, posted: 0 } });
    expect(await rowFor(g)).toMatchObject({ status: "OPEN", kind: "NEEDS_MAPPING", reason });

    await drain(LATE);
    expect(await rowFor(g)).toMatchObject({ status: "OPEN", kind: "NEEDS_MAPPING", reason });
    await expect(resolve(g, { action: "book" })).rejects.toMatchObject({ status: 409 });
    expect(qbo.posts).toHaveLength(0);
  });

  it("finance settles a charge with no order by a hand-booked deposit, which the next run matches", async () => {
    const g = withoutOrder(2);
    await drain();

    qbo.hand("H2", "2026-06-28", 500);
    await drain();
    expect(await rowFor(g)).toMatchObject({ status: "MATCHED", kind: null, depositId: "H2" });
    expect(qbo.posts).toHaveLength(0);
  });

  it("finance settles a charge with no order by matching a deposit of another amount, with a reason", async () => {
    const g = withoutOrder(2);
    await drain();

    qbo.hand("H2", "2026-06-28", 450);
    await expect(resolve(g, { action: "match", depositId: "H2" })).rejects.toMatchObject({ status: 400 });
    expect(await resolve(g, { action: "match", depositId: "H2", reason: "booked net of a fee" })).toMatchObject({ status: "RESOLVED", kind: null, depositId: "H2" });

    await drain();
    expect(await rowFor(g)).toMatchObject({ status: "RESOLVED", depositId: "H2" });
    expect(qbo.posts).toHaveLength(0);
  });

  it("finance settles a charge with no order by dismissing it, and later runs leave it dismissed", async () => {
    const g = withoutOrder(2);
    await drain();

    await expect(resolve(g, { action: "dismiss", basis: "not_to_book", reason: " " })).rejects.toMatchObject({ status: 400 });
    expect(await resolve(g, { action: "dismiss", basis: "booked_by_hand", reason: "booked in the prior year" })).toMatchObject({ status: "RESOLVED", resolution: "DISMISSED", kind: null });

    expect(await drain()).toMatchObject({ post: { posted: 0, held: 0 } });
    expect(await rowFor(g)).toMatchObject({ status: "RESOLVED", resolution: "DISMISSED" });
    expect(qbo.posts).toHaveLength(0);
  });

  it("booking a NO_DEPOSIT payout whose lines are gone holds it and names the gap", async () => {
    await clearAll();
    const g = payout(2, "2026-06-28", 500);
    await drain();
    expect(await rowFor(g)).toMatchObject({ kind: "NO_DEPOSIT" });

    orderLines = [];
    await expect(resolve(g, { action: "book" })).rejects.toMatchObject({ status: 409, message: "The payout is held: orders with no lines: O2" });
    expect(await rowFor(g)).toMatchObject({ kind: "NEEDS_MAPPING", reason: "orders with no lines: O2" });
    expect(qbo.posts).toHaveLength(0);
  });

  it("a held payout whose net changes tracks the new net and stays held", async () => {
    const g = orderPayout(2);
    await drain();
    expect(await rowFor(g)).toMatchObject({ kind: "NEEDS_MAPPING", payoutNetCents: 9830 });

    setPayout(g, { netCents: 9700 });
    await runReconcile(ORG_A, NOW);
    expect(await rowFor(g)).toMatchObject({ status: "OPEN", kind: "NEEDS_MAPPING", payoutNetCents: 9700 });
    const audits = await db.incomeAuditLog.findMany({ where: { action: "reconciliation.needs_mapping", reason: "payout_amount" } });
    expect(audits).toHaveLength(1);
  });

  it("while the Classes can't be read, only payouts with a bucketed sale hold, and no alert fires", async () => {
    owners = [camp];
    bind({ classes: { activeClassIds: async () => { throw new Error("socket hang up"); } } });
    await db.incomeItemCategory.create({ data: { orgId: ORG_A, variantId: "V1", budgetOwnerId: 7, quickBooksAccountId: "82" } });
    await general();
    const held = orderPayout(2);
    const plain = payout(3, "2026-06-28", 500);

    expect(await drain()).toMatchObject({ post: { held: 1, posted: 1 } });
    expect(await rowFor(held)).toMatchObject({ kind: "NEEDS_MAPPING", reason: "bucket 7 can't be checked: QuickBooks Classes can't be read" });
    expect(await rowFor(plain)).toMatchObject({ status: "POSTED" });
    expect(bucketAlerts).toHaveLength(0);
    expect(await db.incomeAuditLog.count({ where: { entityType: "budget_owner" } })).toBe(0);

    bind();
    await drain();
    expect(await rowFor(held)).toMatchObject({ status: "POSTED" });
  });

  it("an alert that is not sent is sent again by the next run, and stops once sent", async () => {
    owners = [{ ...camp, quickBooksClassId: null }];
    const outcomes: (boolean | Error)[] = [new Error("SES down"), false, true];
    let sends = 0;
    bind({
      alerts: {
        postCapReached: async () => {},
        bucketUnusable: async () => {
          const o = outcomes[sends++];
          if (o instanceof Error) throw o;
          return o;
        },
        sweepIncomplete: async () => {},
      },
    });
    await db.incomeItemCategory.create({ data: { orgId: ORG_A, variantId: "V1", budgetOwnerId: 7, quickBooksAccountId: "82" } });

    for (let i = 0; i < 4; i++) await drain();
    expect(sends).toBe(3);
    expect(await db.incomeAuditLog.count({ where: { action: "bucket.unusable" } })).toBe(3);
    expect(await openBucketIssues(ORG_A)).toEqual(new Map([[7, "has no QuickBooks Class"]]));
  });

  it("reassigning a broken bucket's items releases the payout without touching the bucket", async () => {
    owners = [{ ...camp, quickBooksClassId: null }];
    await db.incomeItemCategory.create({ data: { orgId: ORG_A, variantId: "V1", budgetOwnerId: 7, quickBooksAccountId: "82" } });
    await general();
    const g = orderPayout(2);
    await drain();
    expect(await rowFor(g)).toMatchObject({ kind: "NEEDS_MAPPING" });

    await itemCategoryService.setCategory(ORG_A, "V1", null, { userId: 1 }, "82");
    await drain();
    expect(await rowFor(g)).toMatchObject({ status: "POSTED" });
    expect(bucketAlerts).toHaveLength(1);
  });
});

describeDb("item assignment", () => {
  const actor = { userId: 1 };
  const assign = (id: number | null) => itemCategoryService.setCategory(ORG_A, "V1", id, actor);

  it("sets the item's account with its bucket choice, keeps it when the bucket alone changes, and lists it", async () => {
    owners = [{ id: 7, name: "Camp", archivedAt: null, quickBooksClassId: "700" }];
    expect(await itemCategoryService.setCategory(ORG_A, "V1", null, actor, "84")).toMatchObject({ budgetOwnerId: null, quickBooksAccountId: "84" });
    expect(await assign(7)).toMatchObject({ budgetOwnerId: 7, quickBooksAccountId: "84" });
    expect((await itemCategoryService.listItems(ORG_A)).find((i) => i.variantId === "V1")).toMatchObject({ decision: "bucket", quickBooksAccountId: "84" });
    expect(await itemCategoryService.setCategory(ORG_A, "V1", 7, actor, null)).toMatchObject({ quickBooksAccountId: null });
  });

  it("assigns to a live bucket with an active Class, or to general income", async () => {
    owners = [{ id: 7, name: "Camp", archivedAt: null, quickBooksClassId: "700" }];
    expect(await assign(7)).toMatchObject({ budgetOwnerId: 7 });
    expect(await assign(null)).toMatchObject({ budgetOwnerId: null });
    expect(await db.incomeAuditLog.count({ where: { action: "item_category.set" } })).toBe(2);
  });

  it.each([
    ["archived", { id: 7, name: "Camp", archivedAt: new Date("2026-01-01"), quickBooksClassId: "700" }, ["700"], 422],
    ["without a Class", { id: 7, name: "Camp", archivedAt: null, quickBooksClassId: null }, ["700"], 422],
    ["whose Class is inactive", { id: 7, name: "Camp", archivedAt: null, quickBooksClassId: "700" }, [], 422],
  ])("refuses a bucket %s", async (_label, owner, active, status) => {
    owners = [owner];
    activeClasses = active;
    await expect(assign(7)).rejects.toMatchObject({ status: status });
    expect(await db.incomeItemCategory.count()).toBe(0);
  });

  it("refuses a Class the saved list doesn't show as active with the stale-list code", async () => {
    owners = [{ id: 7, name: "Camp", archivedAt: null, quickBooksClassId: "700" }];
    activeClasses = [];
    await expect(assign(7)).rejects.toMatchObject({ status: 422, code: "quickbooks-list-stale" });
  });

  it("checks the saved Class list, never the live one, and refuses a bucket while the saved list is unbound", async () => {
    owners = [{ id: 7, name: "Camp", archivedAt: null, quickBooksClassId: "700" }];
    bind({ classes: { activeClassIds: async () => { throw new Error("socket hang up"); } } });
    expect(await assign(7)).toMatchObject({ budgetOwnerId: 7 });
    bind({ savedClasses: undefined });
    await expect(assign(7)).rejects.toMatchObject({ status: 503 });
    expect(await assign(null)).toMatchObject({ budgetOwnerId: null });
  });
});

describeDb("drainIncomeOutbox — mirror reverts and binding", () => {
  beforeEach(switchOn);

  it("a payout status revert raises DRIFT on a POSTED row, which is never rebooked", async () => {
    const p = payout(2, "2026-06-28", 500);
    await drain();
    expect((await rowFor(p)).status).toBe("POSTED");

    setPayout(p, { status: "in_transit" });
    await drain();
    expect(await rowFor(p)).toMatchObject({ status: "OPEN", kind: "DRIFT", depositId: null });

    setPayout(p, { status: "paid" });
    await drain();
    await drain();
    expect(await rowFor(p)).toMatchObject({ status: "OPEN", kind: "DRIFT" });
    expect(qbo.posts).toHaveLength(1);
  });

  it("a WAITING payout that leaves paid is not posted", async () => {
    const p = payout(2, "2026-06-28", 500);
    configureIncome({ mirror, deposits: quickBooksDepositSource(tokens, realm), booksMap: shopifyMap });
    await runReconcile(ORG_A, NOW);
    expect((await rowFor(p)).status).toBe("WAITING");

    setPayout(p, { status: "in_transit" });
    bind();
    expect(await drain()).toMatchObject({ post: { posted: 0 } });
    expect(qbo.posts).toHaveLength(0);
  });

  it("creates nothing until the mirror is declared newest-wins", async () => {
    bind({ posting: { client: new QuickBooksClient(tokens, realm, new Pacer({ perSecond: 1e6, maxInFlight: 1e6 })), mirrorNewestWins: false, recheckMs: 0 } });
    const p = payout(2, "2026-06-28", 500);
    expect(await drain()).toMatchObject({ reconcile: { status: "ran" }, post: "gated" });
    expect(await rowFor(p)).toMatchObject({ status: "WAITING" });
    expect(qbo.posts).toHaveLength(0);
  });

  it("creates nothing while the finance alert is unbound", async () => {
    bind({ alerts: undefined });
    const p = payout(2, "2026-06-28", 500);
    expect(await drain()).toMatchObject({ reconcile: { status: "ran", matched: 0 }, post: "unbound" });
    expect(await rowFor(p)).toMatchObject({ status: "WAITING" });
    expect(qbo.posts).toHaveLength(0);
  });

  it("never creates a deposit from a hand-loaded mirror payout", async () => {
    const p = payout(2, "2026-06-28", 500);
    setPayout(p, { source: "hand_loaded" });
    expect(await drain()).toMatchObject({ post: { posted: 0, waiting: 0 } });
    expect(qbo.posts).toHaveLength(0);
  });

  describe("a payout first seen after switch-on never sits unseen", () => {
    const LATER = new Date("2026-07-10T12:00:00Z");
    const audits = (action: string) => db.incomeAuditLog.findMany({ where: { orgId: ORG_A, action }, orderBy: { id: "asc" } });

    /** A WAITING payout seen after switch-on, its first post held back by an unbound posting. */
    async function waitingPayout() {
      await switchOn();
      bind({ posting: undefined });
      const p = payout(2, "2026-06-28", 500);
      await drain();
      expect(await rowFor(p)).toMatchObject({ status: "WAITING" });
      bind();
      return p;
    }

    function changeNet(p: string, netCents: number) {
      setPayout(p, { netCents });
      txns[p] = [{ ...txns[p][0], amountCents: netCents, netCents }];
      orderLines = orderLines.map((l) => (l.orderGid === "O2" ? { ...l, priceCents: netCents } : l));
    }

    it("a hand-loaded payout goes to finance, never created, and a hand booking still matches it", async () => {
      await switchOn();
      const p = payout(2, "2026-06-28", 500);
      setPayout(p, { source: "hand_loaded" });
      expect(await drain()).toMatchObject({ reconcile: { opened: 1 }, post: { posted: 0 } });
      expect(await rowFor(p)).toMatchObject({ status: "OPEN", kind: "HAND_LOADED", depositId: null });
      expect((await reconciliationService.listQueue(ORG_A)).map((r) => r.payoutGid)).toEqual([p]);
      expect(qbo.posts).toHaveLength(0);

      qbo.hand("H2", "2026-06-28", 500);
      await drain();
      expect(await rowFor(p)).toMatchObject({ status: "MATCHED", kind: null, depositId: "H2" });
    });

    it("finance can dismiss a hand-loaded payout, and it stays dismissed", async () => {
      await switchOn();
      const p = payout(2, "2026-06-28", 500);
      setPayout(p, { source: "hand_loaded" });
      await drain();
      await resolve(p, { action: "dismiss", basis: "booked_by_hand", reason: "booked in an earlier year" });
      await drain();
      expect(await rowFor(p)).toMatchObject({ status: "RESOLVED", resolution: "DISMISSED" });
    });

    it("a payout that stops being hand-loaded goes back to waiting", async () => {
      await switchOn();
      const p = payout(2, "2026-06-28", 500);
      setPayout(p, { source: "hand_loaded" });
      await drain();
      expect(await rowFor(p)).toMatchObject({ status: "OPEN", kind: "HAND_LOADED" });

      setPayout(p, { source: "api" });
      await runReconcile(ORG_A, NOW);
      expect(await rowFor(p)).toMatchObject({ status: "WAITING", kind: null });
      expect((await audits("reconciliation.waiting")).at(-1)).toMatchObject({ reason: "HAND_LOADED cleared" });
      expect(qbo.posts).toHaveLength(0);
    });

    it("a waiting payout whose net changed tracks the new net and books at it", async () => {
      const p = await waitingPayout();
      bind({ posting: undefined });
      changeNet(p, 600);
      await drain();
      expect(await rowFor(p)).toMatchObject({ status: "WAITING", payoutNetCents: 600 });
      expect((await audits("reconciliation.waiting")).at(-1)).toMatchObject({ reason: "payout_amount" });

      bind();
      await drain();
      expect(await rowFor(p)).toMatchObject({ status: "POSTED", payoutNetCents: 600, depositTotalCents: 600 });
      expect(qbo.posts).toHaveLength(1);
    });

    it("an attempted payout whose net changed goes to finance: the app may have booked the old amount", async () => {
      const p = await waitingPayout();
      await db.payoutReconciliation.update({
        where: { orgId_source_payoutGid: { orgId: ORG_A, source: "shopify", payoutGid: p } },
        data: { qbCreateAttemptedAt: NOW },
      });
      changeNet(p, 600);
      await runReconcile(ORG_A, NOW);
      expect(await rowFor(p)).toMatchObject({ status: "OPEN", kind: "AMBIGUOUS_DEPOSIT", payoutNetCents: 600, qbNote: ATTEMPTED_NET_NOTE });
      expect(qbo.posts).toHaveLength(0);
    });

    it("a payout that left paid waits out its window, then goes to finance", async () => {
      const p = await waitingPayout();
      setPayout(p, { status: "in_transit" });
      expect(await drain()).toMatchObject({ post: { posted: 0, waiting: 1 } });
      expect(await rowFor(p)).toMatchObject({ status: "WAITING" });

      expect(await drain(LATER)).toMatchObject({ reconcile: { opened: 1 }, post: { posted: 0 } });
      expect(await rowFor(p)).toMatchObject({ status: "OPEN", kind: "PAYOUT_NOT_PAID" });
      expect((await audits("reconciliation.opened")).at(-1)).toMatchObject({ reason: "payout_status:in_transit" });
      expect(qbo.posts).toHaveLength(0);
    });

    it("a payout gone from the mirror goes to finance too", async () => {
      const p = await waitingPayout();
      payouts = [];
      await drain(LATER);
      expect(await rowFor(p)).toMatchObject({ status: "OPEN", kind: "PAYOUT_NOT_PAID" });
    });

    it("a payout paid again returns to waiting and books itself", async () => {
      const p = await waitingPayout();
      setPayout(p, { status: "in_transit" });
      await drain(LATER);
      setPayout(p, { status: "paid" });
      await drain(LATER);
      expect(await rowFor(p)).toMatchObject({ status: "POSTED", kind: null });
      expect(qbo.posts).toHaveLength(1);
    });

    it("a dismissed unpaid payout stays dismissed; a change of net still reopens it", async () => {
      const p = await waitingPayout();
      setPayout(p, { status: "failed" });
      await drain(LATER);
      await resolve(p, { action: "dismiss", basis: "not_to_book", reason: "the store reversed this payout" });
      await drain(LATER);
      expect(await rowFor(p)).toMatchObject({ status: "RESOLVED", resolution: "DISMISSED" });

      setPayout(p, { netCents: 600 });
      await drain(LATER);
      expect(await rowFor(p)).toMatchObject({ status: "OPEN", kind: "DRIFT" });
    });

    it("a sum mismatch clears once the transactions catch up, and the payout books itself", async () => {
      await switchOn();
      const p = payout(2, "2026-06-28", 500);
      const all = txns[p];
      txns[p] = [];
      await drain();
      expect(await rowFor(p)).toMatchObject({ status: "OPEN", kind: "TXN_SUM_MISMATCH" });

      txns[p] = all;
      await runReconcile(ORG_A, NOW);
      expect(await rowFor(p)).toMatchObject({ status: "WAITING", kind: null });
      expect((await audits("reconciliation.waiting")).at(-1)).toMatchObject({ reason: "TXN_SUM_MISMATCH cleared" });

      await drain();
      expect(await rowFor(p)).toMatchObject({ status: "POSTED" });
    });

    it("a cleared sum mismatch matches a deposit first", async () => {
      await switchOn();
      const p = payout(2, "2026-06-28", 500);
      const all = txns[p];
      txns[p] = [];
      await drain();
      txns[p] = all;
      qbo.hand("H2", "2026-06-28", 500);
      await drain();
      expect(await rowFor(p)).toMatchObject({ status: "MATCHED", depositId: "H2" });
      expect(qbo.posts).toHaveLength(0);
    });

    it("an attempted sum mismatch stays with finance once the sums agree", async () => {
      await switchOn();
      const p = payout(2, "2026-06-28", 500);
      const all = txns[p];
      txns[p] = [];
      await drain();
      await db.payoutReconciliation.update({
        where: { orgId_source_payoutGid: { orgId: ORG_A, source: "shopify", payoutGid: p } },
        data: { qbCreateAttemptedAt: NOW },
      });
      txns[p] = all;
      await drain();
      expect(await rowFor(p)).toMatchObject({ status: "OPEN", kind: "TXN_SUM_MISMATCH" });
      expect(qbo.posts).toHaveLength(0);
    });
  });

  it("without a posting binding the run only matches; payouts wait", async () => {
    bind({ posting: undefined });
    const p = payout(2, "2026-06-28", 500);
    expect(await drain()).toMatchObject({ reconcile: { status: "ran", matched: 0 }, post: "unbound" });
    expect(await rowFor(p)).toMatchObject({ status: "WAITING" });
    expect(qbo.posts).toHaveLength(0);
  });

  it("finance's retry posts a POST_FAILED payout", async () => {
    const p = payout(2, "2026-06-28", 500);
    qbo.mode = "reject";
    await drain();
    const row = await rowFor(p);
    qbo.mode = "ok";

    expect(await reconciliationService.resolve(ORG_A, row.id, { action: "retry" }, { userId: 9, username: "fin" })).toMatchObject({
      status: "POSTED", origin: "created",
    });
    expect(qbo.posts).toHaveLength(2);
    expect(await db.incomeAuditLog.findFirstOrThrow({ where: { action: "reconciliation.posted" } })).toMatchObject({
      actorUserId: 9, actorUsername: "fin",
    });
  });

  it("one payout failing mid-batch leaves the others posted", async () => {
    payout(2, "2026-06-26", 500);
    const bad = payout(3, "2026-06-27", 400);
    payout(4, "2026-06-28", 300);
    qbo.rejectKeys.add(qbKey("income", bad));

    expect(await drain()).toMatchObject({ post: { posted: 2, failed: 1, capped: null } });
    expect(await rowFor(gid(2))).toMatchObject({ status: "POSTED" });
    expect(await rowFor(bad)).toMatchObject({ status: "OPEN", kind: "POST_FAILED" });
    expect(await rowFor(gid(4))).toMatchObject({ status: "POSTED" });
  });
});

describeDb("income settings", () => {
  const finance = { userId: 9, username: "fin", isFinance: true, isBoard: false };
  const board = { userId: 8, isFinance: false, isBoard: true };

  it("defaults to 25 creates and $25,000 per run for each source", async () => {
    await expect(updateIncomeSettings(ORG_A, {}, finance)).resolves.toEqual({
      maxCreatesPerRun: 25,
      maxCreateCentsPerRun: 2_500_000,
      benevityMaxCreateCentsPerRun: 2_500_000,
      benevityMatchWindowDays: 7,
    });
  });

  it("answers a save with the per-run count as read, a stored one above 100 as 100", async () => {
    await db.incomeOrgSettings.upsert({ where: { orgId: ORG_A }, create: { orgId: ORG_A, maxCreatesPerRun: 1_000 }, update: { maxCreatesPerRun: 1_000 } });
    await expect(updateIncomeSettings(ORG_A, { benevityMatchWindowDays: 3 }, finance)).resolves.toMatchObject({ maxCreatesPerRun: 100, benevityMatchWindowDays: 3 });
  });

  it("finance may lower a cap; raising one takes the board; each change is audited", async () => {
    await updateIncomeSettings(ORG_A, { maxCreatesPerRun: 10 }, finance);
    await expect(updateIncomeSettings(ORG_A, { maxCreatesPerRun: 20 }, finance)).rejects.toMatchObject({ status: 403 });
    await expect(updateIncomeSettings(ORG_A, { maxCreatesPerRun: 20 }, board)).resolves.toMatchObject({ maxCreatesPerRun: 20 });
    await expect(updateIncomeSettings(ORG_A, { maxCreatesPerRun: 1 }, { userId: 7, isFinance: false, isBoard: false })).rejects.toMatchObject({ status: 403 });

    const changes = await db.incomeAuditLog.findMany({ where: { action: "settings.updated" }, orderBy: { id: "asc" } });
    expect(changes.map((c) => [c.actorUserId, c.before, c.after])).toEqual([
      [9, JSON.stringify({ maxCreatesPerRun: 25 }), JSON.stringify({ maxCreatesPerRun: 10 })],
      [8, JSON.stringify({ maxCreatesPerRun: 10 }), JSON.stringify({ maxCreatesPerRun: 20 })],
    ]);
  });
});

describeDb("a second source: Benevity deposits handed over through expectDeposit", () => {
  const BENEVITY_BANK = "36";
  const ROLES: Partial<Record<BooksMapRole, string>> = { ...SHOPIFY_ROLES, BENEVITY_BANK };
  let roleAccounts: Partial<Record<BooksMapRole, string>>;
  const booksMap: BooksMap = { accounts: async () => roleAccounts, classes: async () => new Map([[7, "700"]]) };

  /** A disbursement of a $100 gift to bucket 7 and a $50 match at organization level, each net of its part of a $3 fee. */
  const disbursement = (txnDate = "2026-06-28", over: Partial<ExpectedDeposit> = {}): ExpectedDeposit => ({
    txnDate,
    netCents: 14_700,
    bankRole: "BENEVITY_BANK",
    lines: [
      { accountId: "60", budgetOwnerId: 7, amountCents: 9_800, description: "Benevity donations" },
      { accountId: "61", budgetOwnerId: null, amountCents: 4_900 },
    ],
    memo: "Benevity disbursement D1",
    ...over,
  });
  const expect1 = (key = "D1", e: ExpectedDeposit = disbursement()) => expectDeposit(ORG_A, "benevity", key, e);
  const status = async (key = "D1") => (await depositStatus(ORG_A, "benevity", [key]))[key];

  beforeEach(() => {
    roleAccounts = { ...ROLES };
    owners = [{ id: 7, name: "Camp", archivedAt: null, quickBooksClassId: "700" }];
    bind({ booksMap, org: async () => ({ id: ORG_A, name: "A" }) });
  });

  it("records a deposit once; a repeat changes nothing; a change updates it only while unposted", async () => {
    expect(await expect1()).toBe("recorded");
    expect(await expect1()).toBe("unchanged");
    expect(await rowFor("D1")).toMatchObject({ source: "benevity", status: "WAITING", payoutDate: "2026-06-28", payoutNetCents: 14_700 });
    expect(await status()).toEqual({ state: "waiting" });

    const later = disbursement("2026-06-29", { netCents: 14_800, lines: [{ accountId: "60", budgetOwnerId: 7, amountCents: 14_800 }] });
    expect(await expect1("D1", later)).toBe("updated");
    expect(await rowFor("D1")).toMatchObject({ payoutDate: "2026-06-29", payoutNetCents: 14_800 });

    qbo.hand("H1", "2026-06-29", 14_800, BENEVITY_BANK);
    await runReconcile(ORG_A, NOW);
    expect(await expect1("D1", disbursement())).toBe("frozen");
    expect(await rowFor("D1")).toMatchObject({ status: "MATCHED", depositId: "H1", payoutNetCents: 14_800 });
    expect(await status()).toEqual({ state: "matched", depositId: "H1", txnDate: "2026-06-29", totalCents: 14_800 });
  });

  it("keeps a Shopify payout and a Benevity deposit with one key on separate rows", async () => {
    const key = payout(1, "2026-06-28", 9_900);
    expect(await expect1(key)).toBe("recorded");
    await runReconcile(ORG_A, NOW);
    expect(await expect1(key)).toBe("unchanged");
    const rows = await db.payoutReconciliation.findMany({ where: { orgId: ORG_A, payoutGid: key }, orderBy: { source: "asc" } });
    expect(rows).toMatchObject([
      { source: "benevity", payoutNetCents: 14_700 },
      { source: "shopify", payoutNetCents: 9_900 },
    ]);
  });

  it("drift-checks settled Shopify and Benevity rows with one key against their own payout and deposit", async () => {
    const key = payout(1, "2026-06-28", 9_900);
    await expect1(key);
    qbo.hand("HS", "2026-06-28", 9_900, BANK);
    qbo.hand("HB", "2026-06-28", 14_700, BENEVITY_BANK);
    const rows = () => db.payoutReconciliation.findMany({ where: { orgId: ORG_A, payoutGid: key }, orderBy: { source: "asc" } });

    expect(await runReconcile(ORG_A, NOW)).toMatchObject({ matched: 2, drifted: 0 });
    expect(await rows()).toMatchObject([
      { source: "benevity", status: "MATCHED", depositId: "HB" },
      { source: "shopify", status: "MATCHED", depositId: "HS" },
    ]);

    expect(await runReconcile(ORG_A, NOW)).toMatchObject({ drifted: 0 });
    expect(await rows()).toMatchObject([{ status: "MATCHED" }, { status: "MATCHED" }]);

    qbo.deposits = qbo.deposits.map((d) => (d.Id === "HB" ? { ...d, TotalAmt: 140 } : d));
    expect(await runReconcile(ORG_A, NOW)).toMatchObject({ drifted: 1 });
    expect(await rows()).toMatchObject([
      { source: "benevity", status: "OPEN", kind: "DRIFT", depositId: null },
      { source: "shopify", status: "MATCHED", depositId: "HS" },
    ]);

    setPayout(key, { netCents: 9_800 });
    expect(await runReconcile(ORG_A, NOW)).toMatchObject({ drifted: 1 });
    expect(await rows()).toMatchObject([
      { source: "benevity", payoutNetCents: 14_700 },
      { source: "shopify", status: "OPEN", kind: "DRIFT", depositId: null, payoutNetCents: 9_800 },
    ]);
  });

  it("refuses a deposit whose lines do not sum to its net, and answers nothing for a key it never received", async () => {
    await expect(expect1("D1", disbursement("2026-06-28", { netCents: 1 }))).rejects.toMatchObject({ status: 400 });
    expect(await depositStatus(ORG_A, "benevity", ["D1"])).toEqual({});
  });

  it("matches a hand-booked deposit in the Benevity bank inside donation's ±7-day window, never one in the Shopify bank", async () => {
    await expect1();
    qbo.hand("HS", "2026-06-23", 14_700, BANK);
    qbo.hand("HB", "2026-06-23", 14_700, BENEVITY_BANK);
    expect(await runReconcile(ORG_A, NOW)).toMatchObject({ matched: 1 });
    expect(await rowFor("D1")).toMatchObject({ status: "MATCHED", origin: "matched", depositId: "HB" });
  });

  it("matches a Benevity deposit only inside the org's window setting", async () => {
    await updateIncomeSettings(ORG_A, { benevityMatchWindowDays: 2 }, { userId: 9, isFinance: true, isBoard: false });
    await expect1();
    qbo.hand("HB", "2026-06-23", 14_700, BENEVITY_BANK);

    await runReconcile(ORG_A, NOW);
    expect((await rowFor("D1")).depositId).toBeNull();

    await updateIncomeSettings(ORG_A, { benevityMatchWindowDays: 7 }, { userId: 9, isFinance: true, isBoard: false });
    await runReconcile(ORG_A, NOW);
    expect(await rowFor("D1")).toMatchObject({ status: "MATCHED", depositId: "HB" });
  });

  it("creates a deposit after switch-on with its accounts and Classes from the books map, under income's Benevity key", async () => {
    await switchOn();
    await expect1();
    expect(await drain()).toMatchObject({ post: { posted: 1 } });
    expect(qbo.posts).toHaveLength(1);
    const { key, body } = qbo.posts[0];
    expect(key).toBe(qbKey("income", "benevity:D1"));
    expect(body).toMatchObject({ TxnDate: "2026-06-28", DepositToAccountRef: { value: BENEVITY_BANK } });
    expect(body.Line.map((l) => [l.Amount, l.DepositLineDetail.AccountRef.value, l.DepositLineDetail.ClassRef?.value])).toEqual([
      [98, "60", "700"],
      [49, "61", undefined],
    ]);
    expect(await status()).toMatchObject({ state: "booked", totalCents: 14_700 });
  });

  it("skips a deposit whose role finance has not mapped, without failing it", async () => {
    await switchOn();
    delete roleAccounts.BENEVITY_BANK;
    await expect1();
    expect(await drain()).toMatchObject({ post: { posted: 0, failed: 0, waiting: 1 } });
    expect(qbo.posts).toHaveLength(0);
    expect(await rowFor("D1")).toMatchObject({ status: "WAITING", kind: null });
  });

  it("never books a deposit handed over again between the post's build and its claim; the next turn books the new figures", async () => {
    await switchOn();
    await expect1();
    const { id } = await rowFor("D1");
    const later = disbursement("2026-06-29", { netCents: 14_800, lines: [{ accountId: "60", budgetOwnerId: 7, amountCents: 14_800 }] });
    let turn!: ReturnType<typeof postPayout>;
    // The reconcile lock holds the post between its build and its claim while donation re-sends the deposit, as expectDeposit writes it.
    await db.$transaction(async (tx) => {
      await lockReconciliation(tx, ORG_A, true);
      const pid = await backendPid(tx);
      turn = postPayout(ORG_A, id, { closedThrough: "2026-05-31", mayCreate: true }, true);
      await waitersBehind(db, pid);
      await tx.payoutReconciliation.update({ where: { id }, data: { payoutDate: later.txnDate, payoutNetCents: later.netCents, expected: { ...later } } });
    }, { timeout: 15_000 });

    expect((await turn)?.outcome).toBe("waiting");
    expect(qbo.posts).toHaveLength(0);
    expect(await rowFor("D1")).toMatchObject({ status: "WAITING", postClaimedAt: null, qbCreateAttemptedAt: null });

    expect(await drain()).toMatchObject({ post: { posted: 1 } });
    expect(qbo.posts).toHaveLength(1);
    expect(qbo.posts[0].body).toMatchObject({ TxnDate: "2026-06-29" });
    expect(qbo.posts[0].body.Line.map((l) => l.Amount)).toEqual([148]);
    expect(await rowFor("D1")).toMatchObject({ status: "POSTED", depositTotalCents: 14_800 });
  });

  it("parks a Benevity deposit over its own cents cap while a Shopify payout of the same size posts", async () => {
    await updateIncomeSettings(ORG_A, { benevityMaxCreateCentsPerRun: 10_000 }, { userId: 9, isFinance: true, isBoard: false });
    roleAccounts = { ...ROLES, SHOPIFY_BANK: BANK };
    await switchOn();
    await expect1();
    const p = payout(2, "2026-06-28", 14_700);
    expect(await drain()).toMatchObject({ post: { posted: 1, over_cap: 1 } });
    expect(await rowFor("D1")).toMatchObject({ status: "OPEN", kind: "OVER_CAP" });
    expect(await rowFor(p)).toMatchObject({ status: "POSTED" });
    expect(await status()).toMatchObject({ state: "with_finance", kind: "OVER_CAP" });
  });

  it("notes a deposit uploaded after switch-on but dated in closed books", async () => {
    await switchOn();
    // Benevity's own switch-on.
    await db.incomeOrgSettings.update({ where: { orgId: ORG_A }, data: { benevityQbPostingOnAt: ON_AT } });
    await expect1("D1", disbursement("2026-05-20"));
    expect(await drain()).toMatchObject({ post: { queued: 1 } });
    expect(await rowFor("D1")).toMatchObject({
      status: "OPEN",
      kind: "NO_DEPOSIT",
      qbNote: "Uploaded after posting was switched on, but dated 2026-05-20, in closed books; skip it",
    });
  });

  it("is never drift-checked against the Shopify mirror once posted", async () => {
    await switchOn();
    await expect1();
    await drain();
    expect(await runReconcile(ORG_A, new Date("2026-07-01T12:00:00Z"))).toMatchObject({ drifted: 0 });
    expect(await rowFor("D1")).toMatchObject({ status: "POSTED" });
  });

  it("reopens as drift when its deposit changes, freeing the deposit", async () => {
    await switchOn();
    await expect1();
    await drain();
    const { depositId } = await rowFor("D1");
    qbo.deposits = qbo.deposits.map((d) => (d.Id === depositId ? { ...d, TotalAmt: 140 } : d));
    expect(await runReconcile(ORG_A, new Date("2026-07-01T12:00:00Z"))).toMatchObject({ drifted: 1 });
    expect(await rowFor("D1")).toMatchObject({ status: "OPEN", kind: "DRIFT", depositId: null });
    expect(await status()).toMatchObject({ state: "drifted" });
  });

  it("the orphan sweep reports an unlinked deposit carrying a Benevity row's key", async () => {
    await switchOn();
    await expect1();
    await drain();
    qbo.deposits.push({ Id: "X9", TxnDate: "2026-06-28", TotalAmt: 147, DepositToAccountRef: { value: BENEVITY_BANK }, PrivateNote: `[checkin:${qbKey("income", "benevity:D1")}]` });
    qbo.createdAt.set("X9", Date.now());
    expect(await runIncomeOrphanSweep(ORG_A, new Date())).toMatchObject({ flagged: 1 });
    expect((await rowFor("D1")).qbNote).toBe("app entry X9 is not linked; void or link it");
  });

  const settings = () => db.incomeOrgSettings.findUniqueOrThrow({ where: { orgId: ORG_A } });

  it("a Benevity row due while Shopify posting is gated stamps only Benevity; a Shopify payout seen later still ages out to finance", async () => {
    bind({ booksMap, org: async () => ({ id: ORG_A, name: "A" }), posting: { client: new QuickBooksClient(tokens, realm, new Pacer({ perSecond: 1e6, maxInFlight: 1e6 })), mirrorNewestWins: false, recheckMs: 0 } });
    await expect1();
    await drain();
    expect(await settings()).toMatchObject({ qbPostingOnAt: null, benevityQbPostingOnAt: NOW });

    const p = payout(2, "2026-06-01", 500);
    await drain(new Date("2026-07-01T12:00:00Z"));
    expect(await rowFor(p)).toMatchObject({ status: "OPEN", kind: "NO_DEPOSIT" });
    expect(await settings()).toMatchObject({ qbPostingOnAt: null, benevityQbPostingOnAt: NOW });
  });

  it("Shopify's switch-on never starts Benevity's clock", async () => {
    await switchOn();
    expect(await settings()).toMatchObject({ qbPostingOnAt: ON_AT, benevityQbPostingOnAt: null });
  });

  it("a Benevity source needs only its bank, its lines naming their accounts", () => {
    expect(missingRoles({ source: "benevity", expected: null }, {})).toEqual(["BENEVITY_BANK"]);
    expect(missingRoles({ source: "benevity", expected: null }, { BENEVITY_BANK })).toEqual([]);
    expect(missingRoles({ source: "benevity", expected: disbursement() }, { BENEVITY_BANK })).toEqual([]);
  });

  it("sends finance a deposit stored before its lines named accounts, rather than booking it on a role", async () => {
    await switchOn();
    await expect1();
    const row = await rowFor("D1");
    const legacy = { ...disbursement(), lines: [{ role: "BENEVITY_DONATIONS", budgetOwnerId: 7, amountCents: 14_700 }] };
    await db.payoutReconciliation.update({ where: { id: row!.id }, data: { expected: legacy } });

    expect(await drain()).toMatchObject({ post: { posted: 0, held: 1 } });
    expect(qbo.posts).toHaveLength(0);
    expect(await rowFor("D1")).toMatchObject({ status: "OPEN", kind: "NEEDS_MAPPING", reason: expect.stringMatching(/book it by hand or skip it/) });
  });
});

describeDb("a stuck payout's first-failure time", () => {
  beforeEach(async () => {
    bind({ org: async () => ({ id: ORG_A, name: "A" }) });
    await switchOn();
  });

  const FIRST = new Date("2026-06-01T00:00:00Z");
  /** Back-dates the first failure, so a time kept is told from one set again. */
  const backdate = (g: string) =>
    db.payoutReconciliation.update({ where: { orgId_source_payoutGid: { orgId: ORG_A, source: "shopify", payoutGid: g } }, data: { qbFirstFailedAt: FIRST } });
  async function failedPayout() {
    const p = payout(2, "2026-06-28", 500);
    qbo.mode = "reject";
    await drain();
    expect(await rowFor(p)).toMatchObject({ kind: "POST_FAILED", qbFirstFailedAt: expect.any(Date) });
    await backdate(p);
    return p;
  }
  async function overCapPayout() {
    await updateIncomeSettings(ORG_A, { maxCreateCentsPerRun: 1000 }, { userId: 9, isFinance: true, isBoard: false });
    const p = payout(2, "2026-06-28", 5000);
    await drain();
    expect(await rowFor(p)).toMatchObject({ kind: "OVER_CAP", qbFirstFailedAt: expect.any(Date) });
    await backdate(p);
    return p;
  }

  it("a failed retry keeps it, on the row and on the Problems list", async () => {
    const p = await failedPayout();
    await resolve(p, { action: "retry" });
    expect(await rowFor(p)).toMatchObject({ kind: "POST_FAILED", qbFirstFailedAt: FIRST });
    expect(await stuckItems()).toEqual([expect.objectContaining({ step: "QuickBooks posting", failedAt: FIRST })]);
  });

  it("an over-cap payout has one, and a retry that fails keeps it", async () => {
    const p = await overCapPayout();
    expect(await stuckItems()).toEqual([expect.objectContaining({ step: "QuickBooks posting over cap", failedAt: FIRST })]);
    qbo.mode = "reject";
    await resolve(p, { action: "retry" });
    expect(await rowFor(p)).toMatchObject({ kind: "POST_FAILED", qbFirstFailedAt: FIRST });
  });

  it("a retry of a stuck row with none keeps the time it was listed with", async () => {
    const p = await failedPayout();
    const { id } = await rowFor(p);
    const { updatedAt } = await db.payoutReconciliation.update({ where: { id }, data: { qbFirstFailedAt: null } });
    expect(await stuckItems()).toEqual([expect.objectContaining({ failedAt: updatedAt })]);
    await resolve(p, { action: "retry" });
    expect(await rowFor(p)).toMatchObject({ kind: "POST_FAILED", qbFirstFailedAt: updatedAt });
  });

  it("a post clears it, and a failure after that gets a new one", async () => {
    const p = await failedPayout();
    qbo.mode = "ok";
    await resolve(p, { action: "retry" });
    const posted = await rowFor(p);
    expect(posted).toMatchObject({ status: "POSTED", qbFirstFailedAt: null });

    qbo.deposits = [];
    await db.payoutReconciliation.update({ where: { id: posted.id }, data: { status: "WAITING", resolution: null, origin: null, depositId: null, depositTxnDate: null, depositTotalCents: null } });
    qbo.mode = "reject";
    const before = Date.now();
    await drain();
    const again = await rowFor(p);
    expect(again.kind).toBe("POST_FAILED");
    expect(again.qbFirstFailedAt?.getTime()).toBeGreaterThanOrEqual(before);
  });

  it("a skip clears it", async () => {
    const p = await failedPayout();
    await resolve(p, { action: "dismiss", basis: "booked_by_hand", reason: "booked by hand" });
    expect(await rowFor(p)).toMatchObject({ status: "RESOLVED", qbFirstFailedAt: null });
  });

  it("finance's match clears it", async () => {
    const p = await failedPayout();
    qbo.hand("H2", "2026-06-28", 500);
    await resolve(p, { action: "match", depositId: "H2" });
    expect(await rowFor(p)).toMatchObject({ status: "RESOLVED", depositId: "H2", qbFirstFailedAt: null });
  });

  it("reconcile clears it when an over-cap payout's deposit turns up", async () => {
    const p = await overCapPayout();
    qbo.hand("H2", "2026-06-28", 5000);
    await runReconcile(ORG_A, NOW);
    expect(await rowFor(p)).toMatchObject({ status: "MATCHED", qbFirstFailedAt: null });
  });

  it("reopening for another reason clears it", async () => {
    const p = await failedPayout();
    qbo.hand("H2", "2026-06-28", 500);
    await runReconcile(ORG_A, NOW);
    expect(await rowFor(p)).toMatchObject({ kind: "AMBIGUOUS_DEPOSIT", qbFirstFailedAt: null });
  });

  it("a retry that finds an undecided item holds the payout and clears it", async () => {
    const p = await failedPayout();
    orderLines = orderLines.map((l) => ({ ...l, variantId: "v-new" }));
    await expect(resolve(p, { action: "retry" })).rejects.toMatchObject({ status: 409 });
    expect(await rowFor(p)).toMatchObject({ kind: "NEEDS_MAPPING", qbFirstFailedAt: null });
  });
});

describeDb("finance skips a payout whose create may have landed", () => {
  const SKIP = { action: "dismiss", basis: "not_to_book", reason: "Paid back to the store" } as const;
  const CONFIRMED = { ...SKIP, checkedQuickBooks: true };
  const org = async () => ({ id: ORG_A, name: "A" });
  beforeEach(async () => {
    bind({ org });
    await switchOn();
  });

  /** A payout QuickBooks refused to book: attempted, with finance as POST_FAILED. */
  async function failedPayout() {
    const p = payout(2, "2026-06-28", 500);
    qbo.mode = "reject";
    await drain();
    qbo.mode = "ok";
    expect(await rowFor(p)).toMatchObject({ kind: "POST_FAILED", qbCreateAttemptedAt: expect.any(Date), qbFirstFailedAt: expect.any(Date) });
    return p;
  }
  const keyedDeposit = (p: string, Id: string) => {
    qbo.deposits.push({ Id, TxnDate: "2026-06-28", TotalAmt: 5, DepositToAccountRef: { value: BANK }, PrivateNote: `[checkin:${qbKey("income", p)}]` });
    qbo.createdAt.set(Id, Date.now());
  };
  const skipped = async () => {
    const [entry, ...more] = await db.incomeAuditLog.findMany({ where: { action: "reconciliation.dismissed" } });
    expect(more).toEqual([]);
    return { reason: entry.reason, after: JSON.parse(entry.after ?? "{}") as Record<string, unknown> };
  };

  it.each(["booked_by_hand", "not_to_book"] as const)("records %s as the basis, and no confirmation, when the look finds nothing", async (basis) => {
    const p = await failedPayout();
    expect(await resolve(p, { ...CONFIRMED, basis })).toMatchObject({ status: "RESOLVED", resolution: "DISMISSED" });
    const { reason, after } = await skipped();
    expect(reason).toBe(SKIP.reason);
    expect(after).toMatchObject({ basis, resolution: "DISMISSED" });
    expect(after).not.toHaveProperty("checkedQuickBooks");
    expect(after).not.toHaveProperty("unsureWhy");
  });

  it.each([
    ["the read fails", 503, () => void failLookups(400), /could not be read/],
    ["QuickBooks is not connected", 503, () => bind({ org, posting: undefined }), /not connected/],
    ["two deposits carry the payout's key", 409, (p: string) => { keyedDeposit(p, "7001"); keyedDeposit(p, "7002"); }, /7001, 7002 carry its key/],
    ["another payout holds the app's deposit", 409, async (p: string) => {
      keyedDeposit(p, "7001");
      await db.payoutReconciliation.create({ data: { orgId: ORG_A, payoutGid: gid(9), payoutDate: "2026-06-28", payoutNetCents: 500, status: "RESOLVED", depositId: "7001" } });
    }, /7001 is held by payout/],
  ])("when %s, refuses until finance confirms they checked QuickBooks, then skips and records why the app couldn't tell", async (_name, status, arrange, why) => {
    const p = await failedPayout();
    await arrange(p);

    await expect(resolve(p, SKIP)).rejects.toMatchObject({ status, code: QUICKBOOKS_UNSURE });
    await expect(resolve(p, { ...SKIP, checkedQuickBooks: false })).rejects.toMatchObject({ status, code: QUICKBOOKS_UNSURE });
    expect(await rowFor(p)).toMatchObject({ status: "OPEN", kind: "POST_FAILED" });

    expect(await resolve(p, CONFIRMED)).toMatchObject({
      status: "RESOLVED", resolution: "DISMISSED", kind: null, depositId: null, qbFaultText: null, qbFirstFailedAt: null, qbTransientFailures: 0, postClaimedAt: null,
    });
    expect((await skipped()).after).toMatchObject({ basis: "not_to_book", checkedQuickBooks: true, unsureWhy: expect.stringMatching(why) });
    expect(await stuckItems()).toEqual([]);
  });

  it("links the app's own deposit when the look finds it, even with the confirmation", async () => {
    const p = await failedPayout();
    keyedDeposit(p, "7001");
    expect(await resolve(p, CONFIRMED)).toMatchObject({ status: "POSTED", origin: "created", depositId: "7001" });
    expect(await db.incomeAuditLog.count({ where: { action: "reconciliation.dismissed" } })).toBe(0);
  });

  it("is refused while the payout is being posted, or once it is resolved, even with the confirmation", async () => {
    const p = await failedPayout();
    failLookups(400);
    const { id } = await rowFor(p);
    await db.payoutReconciliation.update({ where: { id }, data: { postClaimedAt: new Date() } });
    await expect(resolve(p, CONFIRMED)).rejects.toMatchObject({ status: 409, code: undefined });
    expect(await rowFor(p)).toMatchObject({ status: "OPEN", kind: "POST_FAILED" });

    await db.payoutReconciliation.update({ where: { id }, data: { postClaimedAt: null } });
    await resolve(p, CONFIRMED);
    await expect(resolve(p, SKIP)).rejects.toMatchObject({ status: 409, code: undefined });
    await expect(resolve(p, CONFIRMED)).rejects.toMatchObject({ status: 409, code: undefined });
  });

  it("never posts a skipped payout, and the daily sweep still flags an app deposit that turns up after a confirmed skip", async () => {
    const p = await failedPayout();
    failLookups(400);
    await resolve(p, CONFIRMED);
    expect((await skipped()).after).not.toHaveProperty("answeredEntries");
    vi.mocked(fetch).mockImplementation(qbo.handle);
    const posts = qbo.posts.length;

    const { id } = await rowFor(p);
    await expect(resolve(p, { action: "retry" })).rejects.toMatchObject({ status: 409 });
    await expect(retryStuckItem({ id: String(id), step: "QuickBooks posting" }, { userId: 9, username: null })).rejects.toMatchObject({ status: 404 });
    expect(await drain()).toMatchObject({ post: { posted: 0 } });

    keyedDeposit(p, "7001");
    expect(await drain(new Date("2026-07-20T12:00:00Z"))).toMatchObject({ reconcile: { matched: 0, drifted: 0 }, post: { posted: 0 } });
    expect(qbo.posts).toHaveLength(posts);

    expect(await runIncomeOrphanSweep(ORG_A, new Date())).toMatchObject({ flagged: 1 });
    expect(await runIncomeOrphanSweep(ORG_A, new Date())).toMatchObject({ flagged: 0 });
    expect(await reconciliationService.listQueue(ORG_A)).toMatchObject([{
      id, status: "RESOLVED", resolution: "DISMISSED", depositId: null,
      qbNote: "app entry 7001 is not linked and was found after this payout was skipped; void it in QuickBooks, or clear this note to leave it there",
    }]);

    await resolve(p, { action: "clear_note", reason: "voided" });
    expect(await runIncomeOrphanSweep(ORG_A, new Date())).toMatchObject({ flagged: 0 });
  });
});

describeDb("drainIncomeOutbox — a QuickBooks throttle", () => {
  beforeEach(switchOn);

  /** QuickBooks answers every create with 429, even after the client's own retry. */
  const throttleCreates = () =>
    vi.mocked(fetch).mockImplementation(async (input, init) =>
      init?.method === "POST" ? new Response("", { status: 429, headers: { "Retry-After": "0" } }) : qbo.handle(input, init),
    );

  it("tries a throttled payout once more, ends the run at the second throttle, and leaves every payout waiting, never POST_FAILED; the next run posts them", async () => {
    const reports: FailureReport[] = [];
    bind({ onFailure: (r) => void reports.push(r) });
    const p = payout(2, "2026-06-28", 500);
    const q = payout(3, "2026-06-29", 700);
    throttleCreates();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(await drain()).toMatchObject({ post: { throttled: 2, failed: 0, posted: 0 } });
    expect(warn).toHaveBeenCalledWith("[income] qb_drain_throttled", { remaining: 2 });
    warn.mockRestore();
    for (const g of [p, q]) expect(await rowFor(g)).toMatchObject({ status: "WAITING", postClaimedAt: null });
    expect(await db.incomeAuditLog.count({ where: { action: "reconciliation.post_failed" } })).toBe(0);
    expect(reports).toEqual([]);

    vi.mocked(fetch).mockImplementation(qbo.handle);
    expect(await drain()).toMatchObject({ post: { posted: 2, throttled: 0 } });
  });

  it("a throttled retry answers 503 and leaves the payout POST_FAILED for finance to retry", async () => {
    const p = payout(2, "2026-06-28", 500);
    qbo.mode = "reject";
    await drain();
    qbo.mode = "ok";
    throttleCreates();

    await expect(reconciliationService.resolve(ORG_A, (await rowFor(p)).id, { action: "retry" }, { userId: 9 })).rejects.toMatchObject({
      status: 503, message: expect.stringContaining("slow down"),
    });
    expect(await rowFor(p)).toMatchObject({ status: "OPEN", kind: "POST_FAILED", postClaimedAt: null });
  });
});

describeDb("drainIncomeOutbox — a post that throws", () => {
  beforeEach(switchOn);

  it("reports the payout whose post throws and posts the next one", async () => {
    const reports: FailureReport[] = [];
    const p = payout(2, "2026-06-28", 500);
    const q = payout(3, "2026-06-29", 700);
    bind({ onFailure: (r) => void reports.push(r), mirror: { ...mirror, payout: async (g) => (g === p ? Promise.reject(new Error("mirror read failed")) : mirror.payout(g)) } });

    expect(await drain()).toMatchObject({ post: { failed: 1, posted: 1 } });
    expect(await rowFor(p)).toMatchObject({ status: "WAITING", depositId: null });
    expect(await rowFor(q)).toMatchObject({ status: "POSTED" });
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ detail: `payout reconciliation ${(await rowFor(p)).id}` });
  });
});

describeDb("drainIncomeOutbox — one retry for a transient failure", () => {
  beforeEach(switchOn);

  it("an outage leaves the payout waiting for the next run, which posts it; finance never sees it", async () => {
    const p = payout(2, "2026-06-28", 500);
    qbo.mode = "down";
    expect(await drain()).toMatchObject({ post: { waiting: 1, failed: 0 } });
    expect(await rowFor(p)).toMatchObject({ status: "WAITING", kind: null, reason: null, qbTransientFailures: 1, postClaimedAt: null });
    expect(qbo.posts).toHaveLength(1);
    expect(qbo.deposits).toHaveLength(0);

    qbo.mode = "ok";
    expect(await drain()).toMatchObject({ post: { posted: 1 } });
    expect(qbo.deposits).toHaveLength(1);
    expect(await rowFor(p)).toMatchObject({ status: "POSTED", qbTransientFailures: 0 });
    expect(await db.incomeAuditLog.count({ where: { action: "reconciliation.post_failed" } })).toBe(0);
  });

  it("a second outage on the retry opens POST_FAILED for finance", async () => {
    const p = payout(2, "2026-06-28", 500);
    qbo.mode = "down";
    await drain();
    expect(await drain()).toMatchObject({ post: { failed: 1 } });
    expect(await rowFor(p)).toMatchObject({ status: "OPEN", kind: "POST_FAILED", reason: "QuickBooks refused: code 3100 (request tid)" });
  });

  it("a refusal opens POST_FAILED on the first run, with no retry", async () => {
    const p = payout(2, "2026-06-28", 500);
    qbo.mode = "reject";
    expect(await drain()).toMatchObject({ post: { failed: 1, waiting: 0 } });
    expect(await rowFor(p)).toMatchObject({ status: "OPEN", kind: "POST_FAILED", qbTransientFailures: 0 });
  });

  it("finance's retry gets no automatic one: an outage answers POST_FAILED at once", async () => {
    const p = payout(2, "2026-06-28", 500);
    qbo.mode = "reject";
    await drain();
    qbo.mode = "down";
    await resolve(p, { action: "retry" });
    expect(await rowFor(p)).toMatchObject({ status: "OPEN", kind: "POST_FAILED", reason: "QuickBooks refused: code 3100 (request tid)", qbTransientFailures: 0 });
  });
});

describeDb("drainIncomeOutbox — an attempted payout whose own-deposit lookup fails", () => {
  beforeEach(switchOn);

  /** A payout whose create QuickBooks throttled: attempted, nothing booked, no transient failure counted. */
  async function throttledCreate(): Promise<string> {
    const p = payout(2, "2026-06-28", 500);
    vi.mocked(fetch).mockImplementation(async (input, init) =>
      init?.method === "POST" ? new Response("", { status: 429, headers: { "Retry-After": "0" } }) : qbo.handle(input, init),
    );
    await drain();
    expect(await rowFor(p)).toMatchObject({ status: "WAITING", qbCreateAttemptedAt: expect.any(Date), qbTransientFailures: 0 });
    return p;
  }

  it("waits for the next run after a first failed lookup, creating nothing until the lookup answers", async () => {
    const p = await throttledCreate();
    failLookups(503);
    expect(await drain()).toMatchObject({ post: { waiting: 1, posted: 0, failed: 0 } });
    expect(await rowFor(p)).toMatchObject({ status: "WAITING", qbTransientFailures: 1, postClaimedAt: null });
    expect(qbo.posts).toHaveLength(0);

    vi.mocked(fetch).mockImplementation(qbo.handle);
    expect(await drain()).toMatchObject({ post: { posted: 1 } });
    expect(await rowFor(p)).toMatchObject({ status: "POSTED", depositTotalCents: 500 });
  });

  it("goes to finance once its retry is used, never booking the payout a second time", async () => {
    const p = payout(2, "2026-06-28", 500);
    qbo.mode = "accept-then-drop";
    failLookups(503);
    await drain();
    expect(await rowFor(p)).toMatchObject({ status: "WAITING", qbTransientFailures: 1 });
    // The deposit QuickBooks accepted is re-dated out of the match window, so only the lookup can find it.
    const own = qbo.deposits.at(-1);
    if (!own) throw new Error("no deposit");
    own.TxnDate = "2026-08-15";
    qbo.mode = "ok";

    expect(await drain()).toMatchObject({ post: { queued: 1, posted: 0 } });
    expect(await rowFor(p)).toMatchObject({
      status: "OPEN", kind: "AMBIGUOUS_DEPOSIT", depositId: null, qbNote: expect.stringContaining("may already have booked this payout; the lookup failed"),
    });
    expect(qbo.posts).toHaveLength(1);
  });

  it("leaves the payout as it was when QuickBooks throttles the lookup; the next run books it once", async () => {
    const p = await throttledCreate();
    failLookups(429);
    expect(await drain()).toMatchObject({ post: { throttled: 2, posted: 0, queued: 0 } });
    expect(await rowFor(p)).toMatchObject({ status: "WAITING", qbTransientFailures: 0, postClaimedAt: null });
    expect(qbo.posts).toHaveLength(0);

    vi.mocked(fetch).mockImplementation(qbo.handle);
    await drain();
    expect(await rowFor(p)).toMatchObject({ status: "POSTED" });
    expect(qbo.posts).toHaveLength(1);
  });
});

describeDb("drainIncomeOutbox — what it may match, and a run that can't finish", () => {
  beforeEach(switchOn);

  it("never takes a deposit finance excluded as the payout's; the app books its own", async () => {
    qbo.hand("H2", "2026-06-28", 500);
    await reconciliationService.excludeDeposit(ORG_A, "H2", "owner loan", finance);
    const p = payout(2, "2026-06-28", 500);

    expect(await drain()).toMatchObject({ post: { posted: 1, matched: 0 } });
    const row = await rowFor(p);
    expect(row).toMatchObject({ status: "POSTED", origin: "created", depositId: qbo.deposits.at(-1)?.Id });
    expect(row.depositId).not.toBe("H2");
  });

  it("finance's retry with two fitting hand entries goes to finance's queue and books nothing more", async () => {
    const p = payout(2, "2026-06-28", 500);
    qbo.mode = "reject";
    await drain();
    qbo.mode = "ok";
    qbo.hand("A", "2026-06-28", 500);
    qbo.hand("B", "2026-06-29", 500);

    expect(await resolve(p, { action: "retry" })).toMatchObject({ status: "OPEN", kind: "AMBIGUOUS_DEPOSIT", depositId: null });
    expect(qbo.posts).toHaveLength(1);
  });

  it("links nothing when QuickBooks throttles the read of a matched deposit; the next retry links it", async () => {
    const p = payout(2, "2026-06-28", 500);
    qbo.mode = "reject";
    await drain();
    qbo.mode = "ok";
    qbo.hand("H2", "2026-06-28", 500);
    let windowReads = 0;
    vi.mocked(fetch).mockImplementation(async (input, init) =>
      new URL(String(input)).searchParams.get("query")?.includes("TxnDate >=") && ++windowReads > 1
        ? new Response("", { status: 429, headers: { "Retry-After": "0" } })
        : qbo.handle(input, init),
    );

    await expect(resolve(p, { action: "retry" })).rejects.toMatchObject({ status: 503 });
    expect(await rowFor(p)).toMatchObject({ status: "OPEN", kind: "POST_FAILED", depositId: null, postClaimedAt: null });

    vi.mocked(fetch).mockImplementation(qbo.handle);
    expect(await resolve(p, { action: "retry" })).toMatchObject({ status: "MATCHED", depositId: "H2" });
    expect(qbo.posts).toHaveLength(1);
  });

  it("stops without parking or alerting when another holder has the lock at an over-cap payout; the next run parks it", async () => {
    await updateIncomeSettings(ORG_A, { maxCreateCentsPerRun: 1000 }, { userId: 9, isFinance: true, isBoard: false });
    const big = payout(2, "2026-06-27", 5000);
    let release = () => {};
    const released = new Promise<void>((r) => (release = r));
    let holder: Promise<void> | undefined;
    // The closing-date read falls after reconcile and before the first post, so the lock is taken between them.
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (!holder && new URL(String(input)).searchParams.get("query")?.includes("Preferences")) {
        await new Promise<void>((locked) => {
          holder = db.$transaction(
            async (tx) => {
              await lockReconciliation(tx, ORG_A, true);
              locked();
              await released;
            },
            { timeout: 30_000 },
          );
        });
      }
      return qbo.handle(input, init);
    });

    const run = await drain().finally(() => release());
    await holder;
    expect(run.post).toBe("busy");
    expect(await rowFor(big)).toMatchObject({ status: "WAITING", kind: null });
    expect(alerts).toHaveLength(0);

    expect(await drain()).toMatchObject({ post: { over_cap: 1 } });
    expect(await rowFor(big)).toMatchObject({ status: "OPEN", kind: "OVER_CAP" });
    expect(alerts).toHaveLength(1);
    expect(qbo.posts).toHaveLength(0);
  });

  it("alerts finance when a run stops at the most entries any run may create", async () => {
    await updateIncomeSettings(ORG_A, { maxCreatesPerRun: 100 }, { userId: 9, isFinance: false, isBoard: true });
    for (let n = 100; n < 201; n++) payout(n, "2026-06-28", n);

    expect(await drain()).toMatchObject({ post: { posted: 100, capped: "count" } });
    expect(alerts).toEqual([expect.objectContaining({ orgId: ORG_A, cap: "count", created: 100, remaining: 1 })]);
    expect(await db.payoutReconciliation.count({ where: { orgId: ORG_A, status: "WAITING" } })).toBe(1);
  }, 60_000);
});

describeDb("reconciliationService — what stops a finance action", () => {
  it("refuses a dismissal when the app's own deposit was linked to another payout meanwhile", async () => {
    await switchOn();
    const p = payout(2, "2026-06-28", 500);
    await droppedForFinance(p);
    const own = qbo.deposits.at(-1);
    if (!own) throw new Error("no deposit");
    const { id } = await rowFor(p);
    const other = await db.payoutReconciliation.create({
      data: { orgId: ORG_A, payoutGid: gid(3), payoutDate: "2026-06-20", payoutNetCents: 999, status: "OPEN", kind: "NO_DEPOSIT" },
    });
    let dismissal!: ReturnType<typeof reconciliationService.dismiss>;
    await db.$transaction(
      async (tx) => {
        await lockReconciliation(tx, ORG_A, true);
        const pid = await backendPid(tx);
        dismissal = reconciliationService.dismiss(ORG_A, id, { basis: "booked_by_hand", reason: "booked elsewhere" }, finance);
        dismissal.catch(() => {});
        await waitersBehind(db, pid);
        await tx.payoutReconciliation.update({ where: { id: other.id }, data: { status: "RESOLVED", depositId: own.Id } });
      },
      { timeout: 15_000 },
    );

    await expect(dismissal).rejects.toMatchObject({ status: 409, message: `App entry ${own.Id} already backs another payout` });
    expect(await rowFor(p)).toMatchObject({ status: "OPEN", kind: "POST_FAILED", depositId: null });
  });

  it("refuses to exclude a deposit when a payout it fits arrives while QuickBooks is read", async () => {
    await switchOn();
    payout(2, "2026-06-28", 500);
    await runReconcile(ORG_A, NOW);
    qbo.hand("H9", "2026-06-28", 75);
    qbo.onWindowRead = async () => {
      qbo.onWindowRead = null;
      await db.payoutReconciliation.create({ data: { orgId: ORG_A, payoutGid: gid(3), payoutDate: "2026-06-28", payoutNetCents: 75, status: "WAITING" } });
    };

    await expect(reconciliationService.excludeDeposit(ORG_A, "H9", "owner loan", finance)).rejects.toMatchObject({
      status: 409, message: expect.stringContaining("changed while QuickBooks was read"),
    });
    expect(await reconciliationService.listExclusions(ORG_A)).toEqual([]);
  });

  it("refuses to book a payout while a role it needs has no account, and leaves it as it was", async () => {
    const p = payout(2, "2026-06-28", 500);
    await drain();
    expect(await rowFor(p)).toMatchObject({ kind: "NO_DEPOSIT" });
    bind({ booksMap: { ...shopifyMap, accounts: async () => ({ ...SHOPIFY_ROLES, SHOPIFY_FEES: undefined }) } });

    await expect(resolve(p, { action: "book" })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("not ready to book") });
    expect(await rowFor(p)).toMatchObject({ status: "OPEN", kind: "NO_DEPOSIT", qbCreateAttemptedAt: null });
    expect(qbo.posts).toHaveLength(0);
  });

  it("refuses to retry a failed payout whose Shopify net changed, and leaves it as it was", async () => {
    await switchOn();
    const p = payout(2, "2026-06-28", 500);
    qbo.mode = "reject";
    await drain();
    qbo.mode = "ok";
    const before = await rowFor(p);
    expect(before).toMatchObject({ status: "OPEN", kind: "POST_FAILED" });
    setPayout(p, { netCents: 600 });

    await expect(resolve(p, { action: "retry" })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("not ready to book") });
    expect(await rowFor(p)).toEqual(before);
    expect(qbo.posts).toHaveLength(1);
  });

  it("refuses to retry a failed payout while another post has it, and leaves it as it was", async () => {
    await switchOn();
    const p = payout(2, "2026-06-28", 500);
    qbo.mode = "reject";
    await drain();
    qbo.mode = "ok";
    await db.payoutReconciliation.update({ where: { id: (await rowFor(p)).id }, data: { postClaimedAt: new Date() } });
    const before = await rowFor(p);
    expect(before).toMatchObject({ status: "OPEN", kind: "POST_FAILED" });

    await expect(resolve(p, { action: "retry" })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("it is being posted") });
    expect(await rowFor(p)).toEqual(before);
    expect(qbo.posts).toHaveLength(1);
  });

  it("refuses to book a payout while another post has it, and leaves it as it was", async () => {
    const p = payout(2, "2026-06-28", 500);
    await drain();
    await db.payoutReconciliation.update({ where: { id: (await rowFor(p)).id }, data: { postClaimedAt: new Date() } });
    const before = await rowFor(p);
    expect(before).toMatchObject({ status: "OPEN", kind: "NO_DEPOSIT" });

    await expect(resolve(p, { action: "book" })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("it is being posted") });
    expect(await rowFor(p)).toEqual(before);
    expect(qbo.posts).toHaveLength(0);
  });

  it("refuses to book a payout another finance holder booked meanwhile, and books it once", async () => {
    const p = payout(2, "2026-06-28", 500);
    await drain();
    expect(await rowFor(p)).toMatchObject({ status: "OPEN", kind: "NO_DEPOSIT" });
    let raced = false;
    // The closing-date read falls after the booking's own status check and before its post.
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (!raced && new URL(String(input)).searchParams.get("query")?.includes("Preferences")) {
        raced = true;
        await resolve(p, { action: "book" });
      }
      return qbo.handle(input, init);
    });

    await expect(resolve(p, { action: "book" })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("its status changed") });
    expect(raced).toBe(true);
    expect(await rowFor(p)).toMatchObject({ status: "POSTED", origin: "created", depositId: qbo.deposits.at(-1)?.Id });
    expect(qbo.posts).toHaveLength(1);
  });

  it("answers a retry with the settled row when another retry booked the payout meanwhile", async () => {
    await switchOn();
    const p = payout(2, "2026-06-28", 500);
    qbo.mode = "reject";
    await drain();
    qbo.mode = "ok";
    let raced = false;
    // The closing-date read falls after the retry's own status check and before its post.
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (!raced && new URL(String(input)).searchParams.get("query")?.includes("Preferences")) {
        raced = true;
        await resolve(p, { action: "retry" });
      }
      return qbo.handle(input, init);
    });

    expect(await resolve(p, { action: "retry" })).toMatchObject({ status: "POSTED", origin: "created" });
    expect(raced).toBe(true);
    expect(qbo.posts).toHaveLength(2);
  });
});
