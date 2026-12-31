/**
 * QuickBooks write path: the outbox drains into QuickBooks through the real QuickBooksClient over an
 * in-memory QBO company. One entry per expense; match before create; the key makes a retry safe.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { ServiceError, type FailureReport } from "@checkin/component-kit";
import { MAX_CREATES_PER_DAY, Pacer, QUICKBOOKS_UNSURE, QuickBooksClient, STALE_CLAIM_MS, qbKey, type QboBill, type QboPurchase } from "@checkin/quickbooks";
import { describeDb, placeIn } from "../helpers/db";
import { inertOutbound, inertQbReader, type Outbound, type OutcomeMail } from "../../contract";
import type { Expense } from "../../db/schema";
import { db } from "../../db";
import type { ExpenseQbMatchState } from "../../generated/prisma/enums";
import { TEST_BUCKETS, bindPorts, catalogResolving, directory, principal, seedApproval, seedExpense, seedHold, seedLineItem, signAllLines, ORG } from "../helpers/seed";
import { updateExpenseSettings } from "../../services/settingsService";
import { checkAndProcessExpense, retryQbPost } from "../../lib/expense-qb-processor";
import { sweepOutcomeNotices } from "../../lib/outcome-notices";
import { expenseReasons } from "../../services/reasonService";
import {
  drainExpenseOutbox, expenseWaitingToPost, postExpenseToQb, sweepExpenseQbStrays,
} from "../../lib/expense-qb-poster";
import { SKIP_BASES, matchExpenseToQb, skipExpenseQb, type SkipInput } from "../../services/qbMatchService";
import { POSTED_CHECK_OFF, SKIPPED_CHECK_OFF, raiseStray } from "../../services/flagService";
import { resubmitHeldExpense, setHeldLineAccount } from "../../services/holdService";
import { runExpenseQbPosting } from "../../services/sweeps";
import { retryStuckItem, stuckItems } from "../../stuckItems";

const PAYMENT_ACCOUNT = "41";
const VENDOR = "77";
/** An account id QuickBooks does not hold: a create naming it is refused. */
const UNKNOWN_ACCOUNT = "999";
/** An account QuickBooks refuses with a different fault code. */
const INACTIVE_ACCOUNT = "998";
const REFUSAL_CODES: Record<string, string> = { [UNKNOWN_ACCOUNT]: "2500", [INACTIVE_ACCOUNT]: "6000" };

interface PostedLine {
  Amount: number;
  AccountBasedExpenseLineDetail: { AccountRef: { value: string }; ClassRef?: { value: string } };
}
interface PostedTxn {
  TxnDate: string;
  AccountRef?: { value: string };
  VendorRef?: { value: string };
  Line: PostedLine[];
  PrivateNote: string;
}

/** Windowed and created-since Purchase/Bill reads, and Purchase/Bill creates. */
class FakeQbo {
  purchases: QboPurchase[] = [];
  bills: QboBill[] = [];
  /** When each entry was created through the API; entries a test pushes by hand predate every attempt. */
  createdAt = new Map<string, Date>();
  posts: { entity: string; key: string; body: PostedTxn }[] = [];
  mode: "ok" | "down" | "accept-then-drop" | "closed" | "revoked" = "ok";
  /** The books closing date Preferences reports. */
  closeDate: string | null = null;
  /** While set, every request waits on it: a QuickBooks call still in flight. */
  gate: Promise<void> | null = null;
  /** Runs inside a create, after QuickBooks applied it and before it answers. */
  onCreate: (() => Promise<void>) | null = null;
  private nextId = 5000;

  handle = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (this.gate) await this.gate;
    const url = new URL(String(input));
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { intuit_tid: "tid" } });
    if (this.mode === "down") return json({ Fault: { Error: [{ code: "3100" }] } }, 503);
    if (this.mode === "revoked") return json({ Fault: { Error: [{ code: "3200" }] } }, 401);
    if ((init?.method ?? "GET") === "GET") {
      if (url.searchParams.get("query") === "SELECT * FROM Preferences") {
        return json({ QueryResponse: { Preferences: [{ AccountingInfoPrefs: this.closeDate ? { BookCloseDate: this.closeDate } : {} }] } });
      }
      const since = /FROM (Purchase|Bill) WHERE MetaData.CreateTime >= '([^']+)' ORDERBY MetaData\.CreateTime STARTPOSITION (\d+) MAXRESULTS (\d+)/.exec(url.searchParams.get("query") ?? "");
      if (since) {
        const list = (since[1] === "Purchase" ? this.purchases : this.bills).filter((t) => (this.createdAt.get(t.Id)?.getTime() ?? 0) >= new Date(since[2]).getTime()).slice(Number(since[3]) - 1, Number(since[3]) - 1 + Number(since[4]));
        return json({ QueryResponse: list.length ? { [since[1]]: list } : {} });
      }
      const m = /FROM (Purchase|Bill) WHERE TxnDate >= '([\d-]+)' AND TxnDate <= '([\d-]+)'/.exec(url.searchParams.get("query") ?? "");
      if (!m) throw new Error(`unexpected query ${url.search}`);
      const list = (m[1] === "Purchase" ? this.purchases : this.bills).filter((t) => t.TxnDate >= m[2] && t.TxnDate <= m[3]);
      return json({ QueryResponse: list.length ? { [m[1]]: list } : {} });
    }
    if (this.mode === "closed") return json({ Fault: { Error: [{ code: "6210" }] } }, 400);
    const entity = url.pathname.endsWith("/bill") ? "Bill" : "Purchase";
    const body = JSON.parse(String(init?.body)) as PostedTxn;
    const refusedWith = [...new Set(body.Line.map((l) => REFUSAL_CODES[l.AccountBasedExpenseLineDetail.AccountRef.value]).filter(Boolean))];
    if (refusedWith.length) return json({ Fault: { Error: refusedWith.map((code) => ({ code })) } }, 400);
    this.posts.push({ entity, key: url.searchParams.get("requestid") ?? "", body });
    const Id = String(this.nextId++);
    const TotalAmt = body.Line.reduce((s, l) => s + Math.round(l.Amount * 100), 0) / 100;
    const row = { Id, TxnDate: body.TxnDate, TotalAmt, AccountRef: body.AccountRef, VendorRef: body.VendorRef, PrivateNote: body.PrivateNote };
    (entity === "Bill" ? this.bills : this.purchases).push(row);
    this.createdAt.set(Id, new Date());
    if (this.onCreate) await this.onCreate();
    if (this.mode === "accept-then-drop") throw new Error("socket hang up");
    return json({ [entity]: { Id } });
  };
}

let qbo: FakeQbo;
let sweepAlerts: { orgId: string; since: Date }[];

const posting = (prod = false) => ({
  client: new QuickBooksClient({ current: async () => "tok" }, { env: "sandbox", realmId: "123" }, new Pacer({ perSecond: 1e6, maxInFlight: 1e6 })),
  paymentAccountId: PAYMENT_ACCOUNT,
  tipAccountId: null, feeAccountId: null,
  paymentType: "CreditCard" as const,
  prod,
  sweepIncomplete: async (event: { orgId: string; since: Date }) => void sweepAlerts.push(event),
});

function bindQbo(prod?: boolean) {
  bindPorts({ quickbooks: { posting: async () => posting(prod) } });
}

/** Posting switched on at `at`; null leaves it off. Expenses seeded later count as submitted after it. */
async function switchedOn(at: Date | null) {
  await db.expenseOrgSettings.upsert({ where: { orgId: ORG }, create: { orgId: ORG, qbPostingOnAt: at }, update: { qbPostingOnAt: at } });
}

const chicagoDay = async (at: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(at);
/** 20:00 on 1 June in Chicago, already 2 June in UTC. */
const CHICAGO_EVENING = new Date("2026-06-02T01:00:00Z");

/** A hand-booked match dated `day`. */
async function handMatched(day: string) {
  const id = await seedExpense({ state: "qb_complete" });
  await db.expense.update({ where: { id }, data: { receiptDate: day, qbMatchState: "MATCHED", qbTxnId: `hand-${day}`, qbTxnEntity: "Purchase" } });
}

/**
 * An expense already in the outbox, every line signed: lines resolved to accounts 60 and 61 and approved
 * in buckets 7 and 100, receipt dated `day`; test data from a TEST- vendor unless told otherwise. A null
 * bucket leaves that line without an approval.
 */
async function outboxed(
  day: string,
  opts: {
    reimburseePersonId?: number;
    amounts?: [number, number];
    isTestData?: boolean;
    vendorName?: string;
    buckets?: [number | null, number | null];
  } = {},
) {
  const vendorName = opts.vendorName ?? "TEST-Acme";
  const [a, b] = opts.amounts ?? [700, 300];
  const id = await seedExpense({
    state: "qb_complete",
    receiptTotalCents: a + b,
    needsReimbursement: opts.reimburseePersonId !== undefined,
    reimburseePersonId: opts.reimburseePersonId,
  });
  await db.expense.update({ where: { id }, data: { receiptDate: day, isTestData: opts.isTestData ?? true, vendorName } });
  const l1 = await seedLineItem(id, { totalPriceCents: a });
  const l2 = await seedLineItem(id, { totalPriceCents: b });
  const [b1, b2] = opts.buckets ?? [7, 100];
  for (const [line, account, bucket] of [[l1, "60", b1], [l2, "61", b2]] as const) {
    await db.expenseLineItem.update({
      where: { id: line },
      data: { manualQbAccount: account, resolvedQbAccount: account, allocatedTaxCents: 0, allocatedShippingCents: 0, allocatedDiscountCents: 0 },
    });
    if (bucket !== null) await seedApproval(id, line, { budgetOwnerId: bucket, status: "approved" });
  }
  await db.expenseEvent.create({ data: { orgId: ORG, expenseId: id } });
  await signAllLines(id);
  return { id, lines: [l1, l2] };
}

/** Waits for the first QuickBooks call, failing after five seconds rather than at the test timeout. */
const untilFetched = () => vi.waitFor(() => expect(fetch).toHaveBeenCalled(), { timeout: 5_000, interval: 5 });

const expenseRow = (id: string) => db.expense.findUniqueOrThrow({ where: { id } });

/** The person pressing Retry on the Problems list or the expense. */
const RETRIER = { userId: 500 };

const WHY: SkipInput = { basis: "booked_by_hand", reason: "why" };
/** The same skip once finance confirmed they checked QuickBooks. */
const CHECKED: SkipInput = { ...WHY, checkedQuickBooks: true };

beforeEach(async () => {
  qbo = new FakeQbo();
  sweepAlerts = [];
  vi.stubGlobal("fetch", vi.fn(qbo.handle));
  bindQbo();
  // Switched on before any seeded expense, with no closing date: nothing dated before 2026 is created.
  if (process.env.EXPENSE_DATABASE_URL) await switchedOn(new Date("2026-01-01T00:00:00Z"));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describeDb("QB-2 posting — create", () => {
  it("posts one Purchase per expense with a line per item, CREATED with the ids stored", async () => {
    await handMatched("2026-08-01");
    const { id, lines } = await outboxed("2026-09-10");

    expect(await postExpenseToQb(ORG, id)).toBe("posted");

    expect(qbo.posts).toHaveLength(1);
    const { entity, key, body } = qbo.posts[0];
    expect(entity).toBe("Purchase");
    expect(key).toBe(qbKey("expense", id));
    expect(body.PrivateNote).toContain(`[checkin:${key}]`);
    expect(body.AccountRef).toEqual({ value: PAYMENT_ACCOUNT });
    expect(body.Line.map((l) => [l.Amount, l.AccountBasedExpenseLineDetail.AccountRef.value])).toEqual([[7, "60"], [3, "61"]]);

    const row = await expenseRow(id);
    expect(row).toMatchObject({ qbMatchState: "CREATED", qbTxnId: qbo.purchases[0].Id, qbTxnEntity: "Purchase", qbVendorId: null });
    const posted = await db.expenseLineItem.findMany({ where: { id: { in: lines } }, orderBy: { id: "asc" } });
    expect(posted.map((l) => l.qbAccountId)).toEqual(["60", "61"]);
  });

  it("posts a reimbursement as a Bill to the reimbursee's Vendor and stores the vendor id", async () => {
    await handMatched("2026-08-01");
    await db.expenseReimburseeVendor.create({ data: { orgId: ORG, reimburseePersonId: 42, qbVendorId: VENDOR } });
    const { id } = await outboxed("2026-09-10", { reimburseePersonId: 42 });

    expect(await postExpenseToQb(ORG, id)).toBe("posted");
    expect(qbo.posts[0].entity).toBe("Bill");
    expect(qbo.posts[0].body.VendorRef).toEqual({ value: VENDOR });
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "CREATED", qbTxnEntity: "Bill", qbVendorId: VENDOR });
  });

  it("queues a reimbursee with no Vendor as AMBIGUOUS and posts nothing", async () => {
    await handMatched("2026-08-01");
    const { id } = await outboxed("2026-09-10", { reimburseePersonId: 43 });

    expect(await postExpenseToQb(ORG, id)).toBe("queued");
    expect(qbo.posts).toHaveLength(0);
    expect((await expenseRow(id)).qbMatchState).toBe("AMBIGUOUS");
  });

  it("posts right after the outbox commit on the request path", async () => {
    await handMatched("2026-08-01");
    bindPorts({
      catalog: catalogResolving({}),
      quickbooks: { posting: async () => posting() },
    });
    const id = await seedExpense({ state: "qb_pending", receiptTotalCents: 500 });
    await db.expense.update({ where: { id }, data: { receiptDate: "2026-09-10", isTestData: true, vendorName: "TEST-Acme" } });
    const line = await seedLineItem(id, { manualQbAccount: "60", totalPriceCents: 500 });
    await seedApproval(id, line, { budgetOwnerId: 7, status: "approved" });
    await signAllLines(id);

    await checkAndProcessExpense(ORG, id);

    expect((await expenseRow(id)).state).toBe("qb_complete");
    expect(qbo.posts).toHaveLength(1);
    expect((await expenseRow(id)).qbMatchState).toBe("CREATED");
  });
});

describeDb("QB-2 posting — outbound gateway", () => {
  it("builds the entry inside quickbooks.create from the rows the gateway passes", async () => {
    await handMatched("2026-08-01");
    const { id } = await outboxed("2026-09-10");
    const calls: { surface: string; models: string[] }[] = [];
    const withoutVendorName: Outbound = (surface, bag, send) => {
      calls.push({ surface, models: Object.keys(bag) });
      return send({ ...bag, Expense: { ...(bag.Expense as Expense), vendorName: undefined } });
    };
    bindPorts({ quickbooks: { posting: async () => posting() }, outbound: withoutVendorName });

    expect(await postExpenseToQb(ORG, id)).toBe("posted");

    expect(calls).toEqual([
      { surface: "quickbooks.create", models: ["Expense", "ExpenseLineItem", "LineItemOwnerApproval", "BudgetOwner", "ExpenseReimburseeVendor"] },
    ]);
    expect(qbo.posts[0].body.PrivateNote).not.toContain("TEST-Acme");
  });

  it("a gateway that refuses sends nothing and records the failure", async () => {
    await handMatched("2026-08-01");
    const { id } = await outboxed("2026-09-10");
    bindPorts({ quickbooks: { posting: async () => posting() }, outbound: inertOutbound });

    expect(await postExpenseToQb(ORG, id)).toBe("failed");
    expect(qbo.posts).toHaveLength(0);
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "NEEDS_FINANCE", qbFirstFailedAt: expect.any(Date), qbLastError: expect.any(String) });
  });
});

describeDb("QB-2 posting — match before create", () => {
  it("links a hand-booked Purchase two days off and creates nothing", async () => {
    await handMatched("2026-08-01");
    const { id } = await outboxed("2026-09-10");
    qbo.purchases.push({ Id: "900", TxnDate: "2026-09-12", TotalAmt: 10, AccountRef: { value: PAYMENT_ACCOUNT } });

    expect(await postExpenseToQb(ORG, id)).toBe("matched");
    expect(qbo.posts).toHaveLength(0);
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "MATCHED", qbTxnId: "900" });
    expect(JSON.parse((await expenseRow(id)).qbMatchBaseline ?? "null")).toEqual({ amountCents: 1000, vendorId: null, txnDate: "2026-09-12" });
    expect((await expenseRow(id)).qbCreateAttemptedAt).not.toBeNull();
  });

  it("with posting off and no closing date nothing is created: the expense goes to finance as UNBOOKED", async () => {
    await switchedOn(null);
    const { id } = await outboxed("2026-09-10");

    expect(await postExpenseToQb(ORG, id)).toBe("queued");
    expect(qbo.posts).toHaveLength(0);
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "UNBOOKED", qbCreateAttemptedAt: null });
  });

  it("an expense submitted after switch-on is created", async () => {
    const { id } = await outboxed("2026-09-10");
    expect(await postExpenseToQb(ORG, id)).toBe("posted");
  });

  it("an expense submitted before switch-on is only matched; with no match it goes to finance as UNBOOKED", async () => {
    const { id } = await outboxed("2026-09-10");
    await switchedOn(new Date(Date.now() + 60_000));

    expect(await postExpenseToQb(ORG, id)).toBe("queued");
    expect(qbo.posts).toHaveLength(0);
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "UNBOOKED", qbCreateAttemptedAt: null });
    expect((await expenseReasons(principal(500, { isFinance: true }), id)).map((r) => r.code)).toContain("QB_UNBOOKED");
  });

  it("an expense submitted before switch-on still matches a hand-booked entry", async () => {
    const { id } = await outboxed("2026-09-10");
    await switchedOn(new Date(Date.now() + 60_000));
    qbo.purchases.push({ Id: "900", TxnDate: "2026-09-10", TotalAmt: 10, AccountRef: { value: PAYMENT_ACCOUNT } });

    expect(await postExpenseToQb(ORG, id)).toBe("matched");
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "MATCHED", qbTxnId: "900" });
  });

  it("with no closing date, nothing dated before switch-on is created", async () => {
    const { id } = await outboxed("2025-12-31");

    expect(await postExpenseToQb(ORG, id)).toBe("queued");
    expect(qbo.posts).toHaveLength(0);
    expect((await expenseRow(id)).qbMatchState).toBe("UNBOOKED");
  });

  it("with no closing date, an evening switch-on creates an expense dated that same org day, and none dated the day before", async () => {
    bindPorts({ orgDay: chicagoDay, quickbooks: { posting: async () => posting() } });
    await switchedOn(CHICAGO_EVENING);
    const sameDay = await outboxed("2026-06-01");
    const dayBefore = await outboxed("2026-05-31", { amounts: [500, 100] });

    expect(await postExpenseToQb(ORG, sameDay.id)).toBe("posted");
    expect(await postExpenseToQb(ORG, dayBefore.id)).toBe("queued");
    expect(qbo.posts.map((p) => p.body.TxnDate)).toEqual(["2026-06-01"]);
    expect((await expenseRow(dayBefore.id)).qbMatchState).toBe("UNBOOKED");
  });

  it("an unreadable closing date creates nothing and leaves the expense as it was", async () => {
    const { id } = await outboxed("2026-09-10");
    vi.mocked(fetch).mockImplementation(async (input, init) =>
      String(input).includes("Preferences") ? new Response("{}", { status: 500 }) : qbo.handle(input, init),
    );

    expect(await postExpenseToQb(ORG, id)).toBe("waiting");
    expect(qbo.posts).toHaveLength(0);
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "UNMATCHED", qbCreateAttemptedAt: null });
  });

  it("a run that cannot read the closing date reports it to the on-failure port and leaves the expense waiting", async () => {
    const { id } = await outboxed("2026-09-10");
    const reports: FailureReport[] = [];
    bindPorts({ quickbooks: { posting: async () => posting() }, onFailure: (r) => void reports.push(r) });
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(fetch).mockImplementation(async (input, init) =>
      String(input).includes("Preferences") ? new Response("{}", { status: 500 }) : qbo.handle(input, init),
    );

    expect(await drainExpenseOutbox()).toMatchObject({ posted: 0, waiting: 1, failed: 0, closeDateRead: false });
    expect(reports).toEqual([expect.objectContaining({ lane: "posting", kind: "system", detail: "books closing date" })]);
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "UNMATCHED", qbCreateAttemptedAt: null });
  });

  it("sends an expense dated on or before the books closing date to finance as UNBOOKED, with a flag when submitted after switch-on", async () => {
    const { id } = await outboxed("2026-09-10");
    qbo.closeDate = "2026-09-10";

    expect(await postExpenseToQb(ORG, id)).toBe("queued");
    expect(qbo.posts).toHaveLength(0);
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "UNBOOKED", qbCreateAttemptedAt: null });
    expect((await db.expenseFlag.findFirstOrThrow({ where: { expenseId: id } })).kind).toBe("QB_POST_HELD");
  });

  it("a books closing date before the expense still lets it be created", async () => {
    await handMatched("2026-08-01");
    const { id } = await outboxed("2026-09-10");
    qbo.closeDate = "2026-08-31";

    expect(await postExpenseToQb(ORG, id)).toBe("posted");
    expect(qbo.posts).toHaveLength(1);
    expect((await expenseRow(id)).qbMatchState).toBe("CREATED");
  });

  it("re-reads the books closing date before the create and holds an expense it covers as UNBOOKED", async () => {
    const { id } = await outboxed("2026-09-10");
    // The run read no closing date; finance closes the period before the create.
    const close = { ok: true as const, date: null };
    qbo.closeDate = "2026-09-30";

    expect(await postExpenseToQb(ORG, id, { close })).toBe("queued");
    expect(qbo.posts).toHaveLength(0);
    expect((await expenseRow(id)).qbMatchState).toBe("UNBOOKED");
  });

  it("a create QuickBooks refuses as a closed period is held as UNBOOKED, never POST_FAILED", async () => {
    const { id } = await outboxed("2026-09-10");
    qbo.mode = "closed";

    expect(await postExpenseToQb(ORG, id)).toBe("queued");
    expect((await expenseRow(id)).qbMatchState).toBe("UNBOOKED");
  });
});

describeDb("QB-2 posting — a failed post is stuck until a retry", () => {
  it("a retry after QBO accepted but the response was lost finds the entry by key, never a second booking", async () => {
    await handMatched("2026-08-01");
    const { id } = await outboxed("2026-09-10");

    qbo.mode = "accept-then-drop";
    expect(await postExpenseToQb(ORG, id)).toBe("failed");
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "NEEDS_FINANCE", qbFirstFailedAt: expect.any(Date), qbLastError: "QBO create Purchase failed: socket hang up" });

    qbo.mode = "ok";
    await retryStuckItem({ id, step: "QuickBooks posting" }, RETRIER);
    expect(qbo.posts).toHaveLength(1);
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "CREATED", qbTxnId: qbo.purchases[0].Id, qbFirstFailedAt: null, qbLastError: null });
  });

  const strayFlag = (id: string) => db.expenseFlag.findFirstOrThrow({ where: { expenseId: id, kind: "QB_DUPLICATE_TO_VOID" } });
  const bookingNote = (entry: string) => `QuickBooks Purchase ${entry} is this expense's booking; do not void it`;

  /** A create QuickBooks applied but whose answer was lost, then the sweep's void-it-or-link-it review of that entry. */
  async function timedOutThenSwept() {
    const { id } = await outboxed("2026-09-10");
    qbo.mode = "accept-then-drop";
    expect(await postExpenseToQb(ORG, id)).toBe("failed");
    qbo.mode = "ok";
    expect(await sweepExpenseQbStrays(ORG, posting())).toMatchObject({ flagged: 1 });
    const created = qbo.purchases[0].Id;
    expect(await strayFlag(id)).toMatchObject({ checkedOffAt: null, observed: JSON.stringify([`Purchase:${created}`]) });
    return { id, created };
  }

  it("a retry that links the entry a timed-out create left checks off the sweep's review of it, audited", async () => {
    const { id, created } = await timedOutThenSwept();

    await retryStuckItem({ id, step: "QuickBooks posting" }, RETRIER);
    expect(qbo.posts).toHaveLength(1);
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "CREATED", qbTxnId: created });
    expect(await strayFlag(id)).toMatchObject({ checkedOffAt: expect.any(Date), notes: bookingNote(created) });
    expect(await db.expenseAuditLog.count({ where: { expenseId: id, action: "flag_checked_off", valueAfter: "QB_DUPLICATE_TO_VOID" } })).toBe(1);
  });

  it("finance's match that links the app's own entry checks off the sweep's review of it", async () => {
    const { id, created } = await timedOutThenSwept();

    await expect(matchExpenseToQb(principal(3, { isFinance: true }), id, "hand-picked")).rejects.toMatchObject({ status: 409, message: expect.stringContaining(created) });
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "CREATED", qbTxnId: created });
    expect(await strayFlag(id)).toMatchObject({ checkedOffAt: expect.any(Date), notes: bookingNote(created) });
  });

  it("a review naming another entry too stays open, saying the linked entry is the expense's booking", async () => {
    const { id, created } = await timedOutThenSwept();
    await raiseStray(db, id, "Purchase:999", "QuickBooks Purchase 999 carries this expense's key but is not linked to it; void it or link it");

    await retryStuckItem({ id, step: "QuickBooks posting" }, RETRIER);
    const flag = await strayFlag(id);
    expect(flag.checkedOffAt).toBeNull();
    expect(flag.detail).toContain(bookingNote(created));
  });

  it("a post that lost its claim after creating reports the entry; the post that took over links it and checks the review off", async () => {
    const { id } = await outboxed("2026-09-10");
    qbo.onCreate = async () => {
      qbo.onCreate = null;
      // The call outlives its claim, so the next drain takes the expense over.
      await db.expense.update({ where: { id }, data: { qbClaimedAt: new Date(Date.now() - STALE_CLAIM_MS - 1000) } });
    };
    expect(await postExpenseToQb(ORG, id)).toBe("waiting");
    const created = qbo.purchases[0].Id;
    expect(await strayFlag(id)).toMatchObject({ checkedOffAt: null, observed: JSON.stringify([`Purchase:${created}`]) });

    expect(await drainExpenseOutbox()).toMatchObject({ posted: 1 });
    expect(qbo.posts).toHaveLength(1);
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "CREATED", qbTxnId: created });
    expect(await strayFlag(id)).toMatchObject({ checkedOffAt: expect.any(Date), notes: bookingNote(created) });
  });

  it("QuickBooks down leaves the expense stuck: the daily run does not retry it, a retry posts it", async () => {
    await handMatched("2026-08-01");
    const { id } = await outboxed("2026-09-10");

    qbo.mode = "down";
    expect(await postExpenseToQb(ORG, id)).toBe("failed");
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "NEEDS_FINANCE", qbFirstFailedAt: expect.any(Date), qbTxnId: null });

    qbo.mode = "ok";
    expect((await runExpenseQbPosting()).qbPost).toMatchObject({ posted: 0 });
    expect((await expenseRow(id)).qbMatchState).toBe("NEEDS_FINANCE");

    await retryStuckItem({ id, step: "QuickBooks posting" }, RETRIER);
    expect((await expenseRow(id)).qbMatchState).toBe("CREATED");
  });

  it("a retry that fails again keeps the first failure time and records the new error", async () => {
    await handMatched("2026-08-01");
    const { id } = await outboxed("2026-09-10");
    qbo.mode = "down";
    await postExpenseToQb(ORG, id);
    const { qbFirstFailedAt } = await expenseRow(id);

    qbo.mode = "accept-then-drop";
    await new Promise((r) => setTimeout(r, 5));
    await expect(retryStuckItem({ id, step: "QuickBooks posting" }, RETRIER)).rejects.toMatchObject({ status: 503, message: expect.stringContaining("failed again") });

    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "NEEDS_FINANCE", qbFirstFailedAt, qbLastError: "QBO create Purchase failed: socket hang up" });
  });

  it("a drain goes on past failures: every due expense is tried once a run and stuck after its retry fails too", async () => {
    await handMatched("2026-08-01");
    const ids = [await outboxed("2026-09-10"), await outboxed("2026-09-11"), await outboxed("2026-09-12"), await outboxed("2026-09-13")].map((o) => o.id);
    qbo.mode = "down";

    expect(await drainExpenseOutbox()).toMatchObject({ waiting: 4, failed: 0, posted: 0 });
    expect(await drainExpenseOutbox()).toMatchObject({ failed: 4, posted: 0 });
    for (const id of ids) expect(await expenseRow(id)).toMatchObject({ qbMatchState: "NEEDS_FINANCE", qbFirstFailedAt: expect.any(Date) });

    qbo.mode = "ok";
    expect(await drainExpenseOutbox()).toMatchObject({ failed: 0, posted: 0 });
    expect(qbo.posts).toHaveLength(0);
  });

  it("a second drain posts nothing more", async () => {
    await handMatched("2026-08-01");
    await outboxed("2026-09-10");
    await drainExpenseOutbox();
    expect(await drainExpenseOutbox()).toMatchObject({ posted: 0 });
    expect(qbo.posts).toHaveLength(1);
  });

  it("does nothing while QuickBooks is unbound", async () => {
    bindPorts({});
    await handMatched("2026-08-01");
    const { id } = await outboxed("2026-09-10");
    expect(await postExpenseToQb(ORG, id)).toBe("unbound");
    expect(await drainExpenseOutbox()).toBe("unbound");
    expect((await expenseRow(id)).qbMatchState).toBe("UNMATCHED");
  });
});

describeDb("QB-2 posting — test-data gate", () => {
  it("outside prod, an expense not flagged as test data is not sent, with a visible reason", async () => {
    const { id } = await outboxed("2026-09-10", { isTestData: false });

    expect(await postExpenseToQb(ORG, id)).toBe("not_sent");
    expect(await drainExpenseOutbox()).toMatchObject({ posted: 0, not_sent: 1 });
    expect(qbo.posts).toHaveLength(0);
    expect((await expenseRow(id)).qbMatchState).toBe("NOT_TEST_DATA");
    const audit = await db.expenseAuditLog.findMany({ where: { expenseId: id } });
    expect(audit.map((a) => a.notes)).toEqual(["not sent to QuickBooks: not test data"]);
  });

  it("outside prod, flagged test data with a real-looking vendor name is not sent", async () => {
    const { id } = await outboxed("2026-09-10", { vendorName: "Home Depot" });

    expect(await postExpenseToQb(ORG, id)).toBe("not_sent");
    expect(qbo.posts).toHaveLength(0);
    expect((await expenseRow(id)).qbMatchState).toBe("NOT_TEST_DATA");
  });

  it("the gate is re-checked each run: flagging the expense later lets the drain post it", async () => {
    const { id } = await outboxed("2026-09-10", { isTestData: false });
    await postExpenseToQb(ORG, id);
    await db.expense.update({ where: { id }, data: { isTestData: true } });

    expect(await drainExpenseOutbox()).toMatchObject({ posted: 1 });
    expect((await expenseRow(id)).qbMatchState).toBe("CREATED");
  });

  it("in prod, test data is refused and never posted", async () => {
    bindQbo(true);
    const { id } = await outboxed("2026-09-10");

    expect(await postExpenseToQb(ORG, id)).toBe("not_sent");
    expect(await drainExpenseOutbox()).toMatchObject({ posted: 0, not_sent: 1 });
    expect(qbo.posts).toHaveLength(0);
    expect((await expenseRow(id)).qbMatchState).toBe("TEST_DATA_REFUSED");
  });

  it("in prod, a real expense posts", async () => {
    bindQbo(true);
    const { id } = await outboxed("2026-09-10", { isTestData: false, vendorName: "Home Depot" });

    expect(await postExpenseToQb(ORG, id)).toBe("posted");
  });
});

describeDb("QB-2 posting — ids are unique per entity type", () => {
  it("a Bill and a Purchase with the same QuickBooks id are both recorded", async () => {
    const purchase = await outboxed("2026-09-10");
    await db.expense.update({ where: { id: purchase.id }, data: { qbMatchState: "CREATED", qbTxnId: "5000", qbTxnEntity: "Purchase" } });
    await db.expenseReimburseeVendor.create({ data: { orgId: ORG, reimburseePersonId: 42, qbVendorId: VENDOR } });
    const { id } = await outboxed("2026-09-11", { reimburseePersonId: 42 });

    expect(await postExpenseToQb(ORG, id)).toBe("posted");
    expect(await expenseRow(id)).toMatchObject({ qbTxnId: "5000", qbTxnEntity: "Bill" });
  });
});

describeDb("QB-2 posting — one claim per QuickBooks entry", () => {
  it("posts two identical expenses as two entries, and flags neither", async () => {
    await handMatched("2026-08-01");
    const first = await outboxed("2026-09-10");
    const second = await outboxed("2026-09-10");

    expect(await postExpenseToQb(ORG, first.id)).toBe("posted");
    expect(await postExpenseToQb(ORG, second.id)).toBe("posted");

    expect(qbo.posts.map((p) => p.key)).toEqual([qbKey("expense", first.id), qbKey("expense", second.id)]);
    const rows = [await expenseRow(first.id), await expenseRow(second.id)];
    expect(rows.map((r) => r.qbMatchState)).toEqual(["CREATED", "CREATED"]);
    expect(rows.map((r) => r.qbTxnId)).toEqual(qbo.purchases.map((p) => p.Id));
    expect(await db.expenseFlag.count({ where: { expenseId: { in: [first.id, second.id] } } })).toBe(0);
  });

  it("never matches an entry a line already holds, and records its own claim", async () => {
    await handMatched("2026-08-01");
    const { id } = await outboxed("2026-09-10");
    qbo.purchases.push({ Id: "900", TxnDate: "2026-09-12", TotalAmt: 10, AccountRef: { value: PAYMENT_ACCOUNT } });
    await db.expenseQbClaim.create({ data: { orgId: ORG, qbTxnEntity: "Purchase", qbTxnId: "900" } });

    expect(await postExpenseToQb(ORG, id)).toBe("posted");
    const row = await expenseRow(id);
    expect(row.qbTxnId).not.toBe("900");
    expect(await db.expenseQbClaim.count({ where: { orgId: ORG, qbTxnEntity: "Purchase", qbTxnId: row.qbTxnId! } })).toBe(1);
  });

  it("an entry it created that is already claimed goes to finance as AMBIGUOUS with a duplicate-to-void review", async () => {
    await handMatched("2026-08-01");
    const { id } = await outboxed("2026-09-10");
    // The fake company hands out 5000 next; a claim on it stands in for one written mid-post.
    await db.expenseQbClaim.create({ data: { orgId: ORG, qbTxnEntity: "Purchase", qbTxnId: "5000" } });

    expect(await postExpenseToQb(ORG, id)).toBe("queued");
    expect(qbo.posts).toHaveLength(1);
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "AMBIGUOUS", qbTxnId: null });
    expect(await db.expenseFlag.count({ where: { expenseId: id, kind: "QB_DUPLICATE_TO_VOID", checkedOffAt: null } })).toBe(1);
  });
});

describeDb("QB-2 posting — bounded retry", () => {
  /** Outboxed through the real processor on one manual line, so a finance retry can rebuild it. */
  async function outboxedManual(account: string) {
    bindPorts({ catalog: catalogResolving({}), quickbooks: { posting: async () => posting() } });
    const id = await seedExpense({ state: "qb_pending", receiptTotalCents: 500 });
    await db.expense.update({ where: { id }, data: { receiptDate: "2026-09-10", isTestData: true, vendorName: "TEST-Acme" } });
    const line = await seedLineItem(id, { manualQbAccount: account, totalPriceCents: 500 });
    await seedApproval(id, line, { budgetOwnerId: 7, status: "approved" });
    await signAllLines(id);
    await checkAndProcessExpense(ORG, id);
    return { id, line };
  }

  it("a refusal is stuck for finance at once, naming its code and request, raising no flag, and the drain stops calling QuickBooks", async () => {
    const { id } = await outboxedManual(UNKNOWN_ACCOUNT);
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "NEEDS_FINANCE", qbFirstFailedAt: expect.any(Date), qbLastError: "QuickBooks refused: code 2500 (request tid)" });
    expect(await db.expenseFlag.count({ where: { expenseId: id } })).toBe(0);
    const last = await db.expenseAuditLog.findFirstOrThrow({ where: { expenseId: id, action: "qb_needs_finance" } });
    expect(last.notes).toBe("QuickBooks refused: code 2500 (request tid)");
    expect((await expenseReasons(principal(500, { isFinance: true }), id)).find((r) => r.code === "QB_POST_FAILED")).toMatchObject({ detail: "QuickBooks refused: code 2500 (request tid)" });

    const windowReads = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("TxnDate")).length;
    const reads = windowReads();
    expect(await drainExpenseOutbox()).toMatchObject({ posted: 0, failed: 0 });
    expect(windowReads()).toBe(reads);
  });

  it("hands a refused create to the on-failure port with its fault codes and request id", async () => {
    const reports: FailureReport[] = [];
    bindPorts({ catalog: catalogResolving({}), quickbooks: { posting: async () => posting() }, onFailure: (r) => void reports.push(r) });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const id = await seedExpense({ state: "qb_pending", receiptTotalCents: 500 });
    await db.expense.update({ where: { id }, data: { receiptDate: "2026-09-10", isTestData: true, vendorName: "TEST-Acme" } });
    const line = await seedLineItem(id, { manualQbAccount: UNKNOWN_ACCOUNT, totalPriceCents: 500 });
    await seedApproval(id, line, { budgetOwnerId: 7, status: "approved" });
    await signAllLines(id);

    await checkAndProcessExpense(ORG, id);

    expect(reports).toEqual([{ lane: "posting", kind: "data", faultCodes: ["2500"], requestId: "tid", detail: `expense ${id}` }]);
  });

  it("hands an outage to the on-failure port as system", async () => {
    await handMatched("2026-08-01");
    const { id } = await outboxed("2026-09-10");
    const reports: FailureReport[] = [];
    bindPorts({ quickbooks: { posting: async () => posting() }, onFailure: (r) => void reports.push(r) });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    qbo.mode = "down";

    expect(await postExpenseToQb(ORG, id)).toBe("failed");

    expect(reports).toEqual([expect.objectContaining({ lane: "posting", kind: "system", detail: `expense ${id}` })]);
  });

  it("finance fixes the account and retries: the account is re-resolved, the expense posts and the posting reason clears", async () => {
    const { id, line } = await outboxedManual(UNKNOWN_ACCOUNT);
    expect((await expenseRow(id)).qbMatchState).toBe("NEEDS_FINANCE");

    const finance = principal(500, { isFinance: true });
    await setHeldLineAccount(finance, id, line, "60");
    await resubmitHeldExpense(finance, id);

    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "CREATED", qbFirstFailedAt: null, qbLastError: null });
    expect((await expenseReasons(finance, id)).map((r) => r.code)).not.toContain("QB_POST_FAILED");
    expect(qbo.posts).toHaveLength(1);
    expect(qbo.posts[0].body.Line[0].AccountBasedExpenseLineDetail.AccountRef).toEqual({ value: "60" });
  });

  it("an error thrown inside the post is stuck at NEEDS_FINANCE too", async () => {
    await handMatched("2026-08-01");
    const { id } = await outboxed("2026-09-10");
    // Another expense already holding the entry id QuickBooks hands out makes the settle throw after QuickBooks answers.
    const holder = await seedExpense({ state: "qb_complete", backfill: true });
    await db.expense.update({ where: { id: holder }, data: { qbTxnEntity: "Purchase", qbTxnId: "5000" } });

    expect(await postExpenseToQb(ORG, id)).toBe("failed");
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "NEEDS_FINANCE", qbFirstFailedAt: expect.any(Date), qbTxnId: null });

    // The retry finds the app's own entry, held by the other expense: finance decides, nothing is created again.
    await expect(retryStuckItem({ id, step: "QuickBooks posting" }, RETRIER)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("still needs finance") });
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "NEEDS_FINANCE", qbFirstFailedAt: null });
    const last = await db.expenseAuditLog.findFirstOrThrow({ where: { expenseId: id, action: "qb_needs_finance" }, orderBy: { id: "desc" } });
    expect(last.notes).toBe(`app entry Purchase 5000 is held by expense ${holder}`);
    expect(qbo.posts).toHaveLength(1);
  });

  it("a retry QuickBooks refuses again stays stuck from its first failure, raising no flag", async () => {
    const { id } = await outboxedManual(UNKNOWN_ACCOUNT);
    const { qbFirstFailedAt } = await expenseRow(id);
    await expect(resubmitHeldExpense(principal(500, { isFinance: true }), id)).rejects.toMatchObject({
      status: 503,
      message: expect.stringContaining("failed again"),
    });

    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "NEEDS_FINANCE", qbFirstFailedAt });
    expect(await db.expenseFlag.count({ where: { expenseId: id } })).toBe(0);
  });

  it("a retry while QuickBooks is down stays stuck", async () => {
    const { id, line } = await outboxedManual(UNKNOWN_ACCOUNT);
    const finance = principal(500, { isFinance: true });
    await setHeldLineAccount(finance, id, line, "60");
    qbo.mode = "down";

    await expect(resubmitHeldExpense(finance, id)).rejects.toMatchObject({ status: 503, message: expect.stringContaining("failed again") });
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "NEEDS_FINANCE", qbFirstFailedAt: expect.any(Date) });
  });

  it("a retry while QuickBooks is not connected answers 503 and changes nothing", async () => {
    const { id, line } = await outboxedManual(UNKNOWN_ACCOUNT);
    const finance = principal(500, { isFinance: true });
    await setHeldLineAccount(finance, id, line, "60");
    bindPorts({ catalog: catalogResolving({}) });

    await expect(resubmitHeldExpense(finance, id)).rejects.toMatchObject({ status: 503, message: expect.stringContaining("isn't connected") });

    expect(await db.expenseAuditLog.count({ where: { expenseId: id, action: "qb_post_retried" } })).toBe(0);
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "NEEDS_FINANCE", qbFirstFailedAt: expect.any(Date) });
    expect(qbo.posts).toHaveLength(0);
  });

  it("a retry while the catalog database does not exist answers 503 naming who fixes it and changes nothing", async () => {
    const { id, line } = await outboxedManual(UNKNOWN_ACCOUNT);
    const finance = principal(500, { isFinance: true });
    await setHeldLineAccount(finance, id, line, "60");
    await db.expenseLineItem.update({ where: { id: line }, data: { partNumber: "PN-1" } });
    const missing = async () => { throw Object.assign(new Error("Database does not exist"), { code: "P1003" }); };
    bindPorts({ catalog: { ...catalogResolving({}), listCategories: missing }, quickbooks: { posting: async () => posting() } });

    await expect(resubmitHeldExpense(finance, id)).rejects.toMatchObject({ status: 503, message: "The catalog database does not exist; the infra operator checks its settings" });

    expect(await db.expenseAuditLog.count({ where: { expenseId: id, action: "qb_post_retried" } })).toBe(0);
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "NEEDS_FINANCE", qbFirstFailedAt: expect.any(Date) });
    expect(qbo.posts).toHaveLength(0);
  });

  it("a retry while the catalog is unreachable answers 503 and changes nothing", async () => {
    const { id, line } = await outboxedManual(UNKNOWN_ACCOUNT);
    const finance = principal(500, { isFinance: true });
    await setHeldLineAccount(finance, id, line, "60");
    await db.expenseLineItem.update({ where: { id: line }, data: { partNumber: "PN-1" } });
    const down = async () => { throw Object.assign(new Error("Can't reach database server"), { code: "P1001" }); };
    bindPorts({ catalog: { ...catalogResolving({}), listCategories: down }, quickbooks: { posting: async () => posting() } });

    await expect(resubmitHeldExpense(finance, id)).rejects.toMatchObject({ status: 503, message: "The catalog is unavailable; try again" });

    expect(await db.expenseAuditLog.count({ where: { expenseId: id, action: "qb_post_retried" } })).toBe(0);
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "NEEDS_FINANCE", qbFirstFailedAt: expect.any(Date) });
    expect(qbo.posts).toHaveLength(0);
  });

  it("a refused retry answers 409 and records no retry", async () => {
    const { id, line } = await outboxedManual(UNKNOWN_ACCOUNT);
    await db.expenseLineItem.update({ where: { id: line }, data: { manualQbAccount: null } });

    await expect(resubmitHeldExpense(principal(500, { isFinance: true }), id)).rejects.toMatchObject({ status: 409 });

    expect(await db.expenseAuditLog.count({ where: { expenseId: id, action: "qb_post_retried" } })).toBe(0);
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "NEEDS_FINANCE", qbFirstFailedAt: expect.any(Date) });
  });

  it("an accepted retry records who asked", async () => {
    const { id, line } = await outboxedManual(UNKNOWN_ACCOUNT);
    const finance = principal(500, { isFinance: true });
    await setHeldLineAccount(finance, id, line, "60");
    await resubmitHeldExpense(finance, id);

    const retried = await db.expenseAuditLog.findMany({ where: { expenseId: id, action: "qb_post_retried" } });
    expect(retried.map((a) => a.userId)).toEqual([500]);
  });
});

describeDb("QB-2 posting — no dollar cap", () => {
  const large = 2_500_100;

  it("an expense over $25,000 posts in an ordinary run beside the others, raising no flag", async () => {
    const small = await outboxed("2026-09-01");
    const big = await outboxed("2026-09-10", { amounts: [large - 300, 300] });
    const after = await outboxed("2026-09-11");

    expect(await drainExpenseOutbox()).toMatchObject({ posted: 3, capped: null });
    for (const { id } of [small, big, after]) expect((await expenseRow(id)).qbMatchState).toBe("CREATED");
    expect(await db.expenseFlag.count({ where: { expenseId: big.id } })).toBe(0);
  });

  it("a request-path post of a large expense posts", async () => {
    const { id } = await outboxed("2026-09-10", { amounts: [large - 300, 300] });
    expect(await postExpenseToQb(ORG, id)).toBe("posted");
  });
});

const OTHER_ORG = "org-other";

/** Audit rows for `n` QuickBooks creates at `changedAt`, as settle() writes them. */
async function createdAt(n: number, changedAt: Date, orgId = ORG) {
  const id = await seedExpense({ state: "qb_complete", orgId });
  await db.expenseAuditLog.createMany({
    data: Array.from({ length: n }, () => ({ expenseId: id, userId: 0, action: "qb_created", fieldChanged: "qbMatchState", changedAt })),
  });
}

describeDb("QB-2 posting — daily ceiling", () => {
  it("at the ceiling nothing is sent: the expense waits, not stuck, and the drain logs the cap once", async () => {
    await createdAt(MAX_CREATES_PER_DAY, new Date());
    const a = await outboxed("2026-09-10");
    await outboxed("2026-09-11");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(await postExpenseToQb(ORG, a.id)).toBe("waiting");
    expect(await drainExpenseOutbox()).toMatchObject({ posted: 0, failed: 0, capped: "day" });

    expect(qbo.posts).toHaveLength(0);
    expect(await expenseRow(a.id)).toMatchObject({ qbMatchState: "UNMATCHED", qbFirstFailedAt: null });
    expect(warn.mock.calls.filter(([m]) => String(m).includes('"qb_daily_cap"'))).toHaveLength(1);
    warn.mockRestore();
  });

  it("another org's creates do not count toward this org's ceiling", async () => {
    await createdAt(MAX_CREATES_PER_DAY, new Date(), OTHER_ORG);
    const { id } = await outboxed("2026-09-10");

    expect(await postExpenseToQb(ORG, id)).toBe("posted");
  });

  it("the drain leaves another org's outboxed expense alone", async () => {
    const mine = await outboxed("2026-09-10");
    const theirs = await outboxed("2026-09-11");
    await db.expense.update({ where: { id: theirs.id }, data: { orgId: OTHER_ORG } });
    await db.expenseEvent.updateMany({ where: { expenseId: theirs.id }, data: { orgId: OTHER_ORG } });

    expect(await drainExpenseOutbox()).toMatchObject({ posted: 1 });
    expect((await expenseRow(mine.id)).qbMatchState).toBe("CREATED");
    expect((await expenseRow(theirs.id)).qbMatchState).toBe("UNMATCHED");
  });

  it("a stale claim at the ceiling is released to POST_FAILED", async () => {
    await createdAt(MAX_CREATES_PER_DAY, new Date());
    const { id } = await outboxed("2026-09-10");
    await db.expense.update({ where: { id }, data: { qbMatchState: "POSTING", qbClaimedAt: new Date(Date.now() - STALE_CLAIM_MS - 1000) } });
    vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(await postExpenseToQb(ORG, id)).toBe("waiting");
    expect(qbo.posts).toHaveLength(0);
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "POST_FAILED", qbClaimedAt: null });
  });

  it("the drain stops at the ceiling partway through a run", async () => {
    await createdAt(MAX_CREATES_PER_DAY - 1, new Date());
    const first = await outboxed("2026-09-10");
    const second = await outboxed("2026-09-11");

    expect(await drainExpenseOutbox()).toMatchObject({ posted: 1, capped: "day" });
    expect((await expenseRow(first.id)).qbMatchState).toBe("CREATED");
    expect((await expenseRow(second.id)).qbMatchState).toBe("UNMATCHED");
  });

  it("takes the org's daily limit from settings", async () => {
    await createdAt(2, new Date());
    await db.expenseOrgSettings.upsert({ where: { orgId: ORG }, create: { orgId: ORG, qbMaxCreatesPerDay: 2 }, update: { qbMaxCreatesPerDay: 2 } });
    const { id } = await outboxed("2026-09-10");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(await postExpenseToQb(ORG, id)).toBe("waiting");
    expect(await drainExpenseOutbox()).toMatchObject({ posted: 0, capped: "day" });

    const logged = warn.mock.calls.map(([m]) => JSON.parse(String(m))).filter((m) => m.event === "qb_daily_cap");
    expect(logged).toEqual([expect.objectContaining({ cap: 2 })]);
    warn.mockRestore();
  });

  it("takes the org's per-run limit from settings", async () => {
    await db.expenseOrgSettings.upsert({ where: { orgId: ORG }, create: { orgId: ORG, qbMaxCreatesPerRun: 1 }, update: { qbMaxCreatesPerRun: 1 } });
    await outboxed("2026-09-10");
    await outboxed("2026-09-11");

    expect(await drainExpenseOutbox()).toMatchObject({ posted: 1, capped: "count" });
  });

  it("matches only inside the org's window from settings", async () => {
    await db.expenseOrgSettings.upsert({ where: { orgId: ORG }, create: { orgId: ORG, qbMatchWindowDays: 1 }, update: { qbMatchWindowDays: 1 } });
    const { id } = await outboxed("2026-09-10");
    qbo.purchases.push({ Id: "900", TxnDate: "2026-09-12", TotalAmt: 10, AccountRef: { value: PAYMENT_ACCOUNT } });

    expect(await postExpenseToQb(ORG, id)).toBe("posted");
  });

  describe("counted from the org's midnight", () => {
    /** Midnight on 1 June in Chicago. */
    const midnight = new Date("2026-06-01T05:00:00Z");
    beforeEach(() => bindPorts({ orgDay: chicagoDay, orgDayStart: async () => midnight, quickbooks: { posting: async () => posting() } }));
    afterEach(() => void vi.useRealTimers());

    it("creates from before the org's midnight do not count, though UTC is on the same day", async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-06-01T15:00:00Z") });
      await createdAt(MAX_CREATES_PER_DAY, new Date(midnight.getTime() - 1));
      const { id } = await outboxed("2026-09-10");

      expect(await postExpenseToQb(ORG, id)).toBe("posted");
    });

    it("creates from earlier in the org's day still count in the evening, though UTC is on the next day", async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: CHICAGO_EVENING });
      await createdAt(MAX_CREATES_PER_DAY, midnight);
      const { id } = await outboxed("2026-09-10");
      vi.spyOn(console, "warn").mockImplementation(() => {});

      expect(await postExpenseToQb(ORG, id)).toBe("waiting");
      expect(await drainExpenseOutbox()).toMatchObject({ posted: 0, capped: "day" });
      expect(qbo.posts).toHaveLength(0);
    });
  });

  it("the post right after sign-off respects the ceiling and leaves the expense for a later run", async () => {
    await createdAt(MAX_CREATES_PER_DAY, new Date());
    bindPorts({ catalog: catalogResolving({}), quickbooks: { posting: async () => posting() } });
    const id = await seedExpense({ state: "qb_pending", receiptTotalCents: 500 });
    await db.expense.update({ where: { id }, data: { receiptDate: "2026-09-10", isTestData: true, vendorName: "TEST-Acme" } });
    await seedLineItem(id, { manualQbAccount: "60", totalPriceCents: 500 });
    await signAllLines(id);

    await checkAndProcessExpense(ORG, id);

    expect(qbo.posts).toHaveLength(0);
    expect(await expenseRow(id)).toMatchObject({ state: "qb_complete", qbMatchState: "UNMATCHED", qbFirstFailedAt: null });
  });
});

describeDb("QB-2 posting — checks at post time", () => {
  it("re-checks the sign-off seats under the lock: a voided seat holds the post", async () => {
    const { id, lines } = await outboxed("2026-09-10");
    await db.expenseLineSignoff.deleteMany({ where: { lineItemId: lines[0], seat: "TREASURER" } });

    expect(await postExpenseToQb(ORG, id)).toBe("waiting");
    expect(await drainExpenseOutbox()).toMatchObject({ posted: 0, waiting: 1 });
    expect(qbo.posts).toHaveLength(0);
    expect((await expenseRow(id)).qbMatchState).toBe("UNMATCHED");
    expect(await db.expenseFlag.findMany({ where: { expenseId: id }, select: { kind: true, audience: true, detail: true } })).toEqual([
      { kind: "QB_POST_HELD", audience: "FINANCE", detail: "closed but not posted: a line is missing a sign-off seat" },
    ]);

    await db.expenseFlag.updateMany({ where: { expenseId: id }, data: { checkedOffAt: new Date(), checkedOffByUserId: 3 } });
    expect(await drainExpenseOutbox()).toMatchObject({ waiting: 1 });
    expect((await db.expenseFlag.findFirstOrThrow({ where: { expenseId: id } })).checkedOffAt).not.toBeNull();
  });

  it("a reimbursee's membership lapsing after close asks for no Board seat", async () => {
    await handMatched("2026-08-01");
    await db.expenseReimburseeVendor.create({ data: { orgId: ORG, reimburseePersonId: 42, qbVendorId: VENDOR } });
    const { id } = await outboxed("2026-09-10", { reimburseePersonId: 42 });
    await db.expenseLineSignoff.deleteMany({ where: { expenseId: id, seat: "BOARD" } });
    bindPorts({ quickbooks: { posting: async () => posting() }, signoff: directory({ nonMembers: [42] }) });

    await placeIn(id, "qb_pending");
    expect(await postExpenseToQb(ORG, id)).toBe("waiting");

    await placeIn(id, "qb_complete");
    expect(await postExpenseToQb(ORG, id)).toBe("posted");
    expect(await db.expenseFlag.count({ where: { expenseId: id } })).toBe(0);
  });

  it("a Board-review total lowered after close asks for no Board approval", async () => {
    await handMatched("2026-08-01");
    const { id } = await outboxed("2026-09-10", { amounts: [100_000, 50_000] });
    await db.expense.update({ where: { id }, data: { boardAuthorization: null } });
    await updateExpenseSettings(ORG, { boardReviewTotalCents: 100_000 }, principal(3, { isFinance: true }));

    await placeIn(id, "qb_pending");
    expect(await postExpenseToQb(ORG, id)).toBe("waiting");

    await placeIn(id, "qb_complete");
    expect(await postExpenseToQb(ORG, id)).toBe("posted");
    expect(await db.expenseFlag.count({ where: { expenseId: id } })).toBe(0);
  });

  it("a held flag still open when the expense posts is checked off by the post", async () => {
    const { id, lines } = await outboxed("2026-09-10");
    await db.expenseLineSignoff.deleteMany({ where: { lineItemId: lines[0], seat: "TREASURER" } });
    expect(await postExpenseToQb(ORG, id)).toBe("waiting");

    await db.expenseLineSignoff.create({ data: { expenseId: id, lineItemId: lines[0], seat: "TREASURER", signerUserId: 9002 } });
    expect(await postExpenseToQb(ORG, id)).toBe("posted");

    expect(await db.expenseFlag.findFirstOrThrow({ where: { expenseId: id, kind: "QB_POST_HELD" } })).toMatchObject({
      checkedOffByUsername: "system",
      notes: POSTED_CHECK_OFF,
    });
    expect(await db.expenseAuditLog.count({ where: { expenseId: id, action: "flag_checked_off", valueAfter: "QB_POST_HELD" } })).toBe(1);
  });

  it("a checked-off held flag reopens when the hold's reason changes", async () => {
    const { id, lines } = await outboxed("2026-09-10");
    await db.expenseLineSignoff.deleteMany({ where: { lineItemId: lines[0], seat: "TREASURER" } });
    expect(await postExpenseToQb(ORG, id)).toBe("waiting");
    await db.expenseFlag.updateMany({ where: { expenseId: id }, data: { checkedOffAt: new Date(), checkedOffByUserId: 3 } });

    await db.expenseLineSignoff.create({ data: { expenseId: id, lineItemId: lines[0], seat: "TREASURER", signerUserId: 9002 } });
    await db.lineItemOwnerApproval.updateMany({ where: { expenseId: id }, data: { status: "pending" } });
    expect(await postExpenseToQb(ORG, id)).toBe("waiting");

    expect(await db.expenseFlag.findMany({ where: { expenseId: id }, select: { detail: true, checkedOffAt: true } })).toEqual([
      { detail: "closed but not posted: a line is not approved: it is pending, under exception, waiting for its new bucket's approver, or rejected", checkedOffAt: null },
    ]);
  });

  it("a held stale claim is released to POST_FAILED", async () => {
    const { id, lines } = await outboxed("2026-09-10");
    await db.expenseLineSignoff.deleteMany({ where: { lineItemId: lines[0], seat: "TREASURER" } });
    await db.expense.update({ where: { id }, data: { qbMatchState: "POSTING", qbClaimedAt: new Date(Date.now() - STALE_CLAIM_MS - 1000) } });
    vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(await postExpenseToQb(ORG, id)).toBe("waiting");
    expect(qbo.posts).toHaveLength(0);
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "POST_FAILED", qbClaimedAt: null });
  });

  it("a hold on an expense not yet closed waits without a flag", async () => {
    const { id, lines } = await outboxed("2026-09-10");
    await placeIn(id, "qb_pending");
    await db.expenseLineSignoff.deleteMany({ where: { lineItemId: lines[0], seat: "TREASURER" } });

    expect(await postExpenseToQb(ORG, id)).toBe("waiting");
    expect(qbo.posts).toHaveLength(0);
    expect(await db.expenseFlag.count({ where: { expenseId: id } })).toBe(0);
  });

  it.each(["rejected", "exception_raised", "pending", "finance_assigned"] as const)("a line approval that turns %s after the outbox holds the post", async (status) => {
    const { id, lines } = await outboxed("2026-09-10", { buckets: [null, null] });
    await seedApproval(id, lines[0], { budgetOwnerId: 7, status: "approved" });
    const late = await seedApproval(id, lines[1], { budgetOwnerId: 100, status: "approved" });
    await db.lineItemOwnerApproval.update({ where: { id: late }, data: { status } });

    expect(await postExpenseToQb(ORG, id)).toBe("waiting");
    expect(await drainExpenseOutbox()).toMatchObject({ posted: 0, waiting: 1 });
    expect(qbo.posts).toHaveLength(0);
    expect((await db.expenseFlag.findFirstOrThrow({ where: { expenseId: id } })).kind).toBe("QB_POST_HELD");

    await db.lineItemOwnerApproval.update({ where: { id: late }, data: { status: "approved" } });
    expect(await postExpenseToQb(ORG, id)).toBe("posted");
  });

  it("an unknown reimbursee holds the post", async () => {
    const { id } = await outboxed("2026-09-10", { reimburseePersonId: 42 });
    await db.expense.update({ where: { id }, data: { reimburseePersonId: null } });

    expect(await postExpenseToQb(ORG, id)).toBe("waiting");
    expect(qbo.posts).toHaveLength(0);
  });

  it("tax waiting on finance holds the post, and finance's approval of that amount releases it", async () => {
    const { id } = await outboxed("2026-09-10");
    await placeIn(id, "qb_pending", { taxCents: 100 });

    expect(await postExpenseToQb(ORG, id)).toBe("waiting");
    expect(await drainExpenseOutbox()).toMatchObject({ posted: 0, waiting: 1 });
    expect(qbo.posts).toHaveLength(0);
    expect((await expenseRow(id)).qbMatchState).toBe("UNMATCHED");
    expect((await expenseReasons(principal(3, { isFinance: true }), id)).map((r) => r.code)).toContain("TAX_NOT_REVIEWED");

    await db.expenseTaxApproval.create({ data: { expenseId: id, taxCents: 100, approvedByUserId: 3 } });
    expect(await postExpenseToQb(ORG, id)).toBe("posted");
  });

  it("tax changed after finance approved it holds the post again", async () => {
    const { id } = await outboxed("2026-09-10");
    await db.expenseTaxApproval.create({ data: { expenseId: id, taxCents: 100, approvedByUserId: 3 } });
    await db.expense.update({ where: { id }, data: { taxCents: 120 } });

    expect(await postExpenseToQb(ORG, id)).toBe("waiting");
    expect(qbo.posts).toHaveLength(0);
    expect((await db.expenseFlag.findFirstOrThrow({ where: { expenseId: id } })).detail).toBe("closed but not posted: the expense's tax waits on finance");
  });
});

describeDb("QB-2 posting — claim, call, settle", () => {
  /** Holds QuickBooks mid-call until the returned release runs. */
  function holdQbo() {
    let release!: () => void;
    qbo.gate = new Promise((r) => { release = r; });
    return () => { qbo.gate = null; release(); };
  }

  it("holds no row lock during the QuickBooks call, and the row reads POSTING meanwhile", async () => {
    const { id } = await outboxed("2026-09-10");
    const release = holdQbo();
    const post = postExpenseToQb(ORG, id, { close: { ok: true, date: null } });
    await untilFetched();

    const locked = await db.$transaction((tx) => tx.$queryRaw<{ id: string }[]>`SELECT id FROM expenses WHERE id = ${id} FOR UPDATE NOWAIT`);
    expect(locked).toHaveLength(1);
    expect((await expenseRow(id)).qbMatchState).toBe("POSTING");

    release();
    expect(await post).toBe("posted");
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "CREATED", qbClaimedAt: null });
  });

  it("a retry cannot re-resolve the accounts while a post is in flight", async () => {
    const { id, lines } = await outboxed("2026-09-10");
    await db.expense.update({ where: { id }, data: { qbMatchState: "POST_FAILED" } });
    const accounts = () => db.expenseLineItem.findMany({ where: { id: { in: lines } }, orderBy: { id: "asc" }, select: { resolvedQbAccount: true } });
    const before = await accounts();
    const release = holdQbo();
    const post = postExpenseToQb(ORG, id, { close: { ok: true, date: null } });
    await untilFetched();

    expect(await retryQbPost(ORG, id, { userId: 500 })).toBe(false);
    expect(await accounts()).toEqual(before);

    release();
    expect(await post).toBe("posted");
    expect(qbo.posts).toHaveLength(1);
  });

  it("a fresh claim is left alone by the request path and the drain", async () => {
    const { id } = await outboxed("2026-09-10");
    await db.expense.update({ where: { id }, data: { qbMatchState: "POSTING", qbClaimedAt: new Date() } });

    expect(await postExpenseToQb(ORG, id)).toBe("waiting");
    expect(await drainExpenseOutbox()).toMatchObject({ posted: 0 });
    expect(qbo.posts).toHaveLength(0);
  });

  it("a stale claim whose call did create the entry is taken over by key, never booked twice", async () => {
    const { id } = await outboxed("2026-09-10");
    expect(await postExpenseToQb(ORG, id)).toBe("posted");
    const created = qbo.purchases[0].Id;
    // The process died after QuickBooks created the entry and before the settle committed.
    await db.expense.update({
      where: { id },
      data: { qbMatchState: "POSTING", qbClaimedAt: new Date(Date.now() - STALE_CLAIM_MS - 1000), qbTxnId: null, qbTxnEntity: null },
    });
    await db.expenseQbClaim.deleteMany({ where: { orgId: ORG, qbTxnId: created } });

    expect(await drainExpenseOutbox()).toMatchObject({ posted: 1 });
    expect(qbo.posts).toHaveLength(1);
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "CREATED", qbTxnId: created, qbClaimedAt: null });
  });
});

describeDb("QB-2 posting — a drain never stops on failures", () => {
  it("a refusal is stuck and the run goes on past it", async () => {
    await outboxed("2026-09-10");
    const { id: refused } = await outboxed("2026-09-11");
    await db.expenseLineItem.updateMany({ where: { expenseId: refused }, data: { resolvedQbAccount: UNKNOWN_ACCOUNT } });
    await outboxed("2026-09-12");

    expect(await drainExpenseOutbox()).toMatchObject({ posted: 2, failed: 1 });
    expect(await expenseRow(refused)).toMatchObject({ qbMatchState: "NEEDS_FINANCE", qbFirstFailedAt: expect.any(Date), qbLastError: "QuickBooks refused: code 2500 (request tid)" });
  });

  it("a revoked QuickBooks login leaves every due expense stuck", async () => {
    const ids = [];
    for (let d = 10; d < 13; d++) ids.push((await outboxed(`2026-09-${d}`)).id);
    qbo.mode = "revoked";

    expect(await drainExpenseOutbox()).toMatchObject({ failed: 3 });
    for (const id of ids) expect(await expenseRow(id)).toMatchObject({ qbMatchState: "NEEDS_FINANCE", qbFirstFailedAt: expect.any(Date) });
  });
});

describeDb("QB-2 posting — a line's account after posting", () => {
  const finance = principal(500, { isFinance: true });

  it.each(["POSTING", "CREATED", "MATCHED"] as const)("refuses to set a line's account once the expense is %s", async (qbMatchState) => {
    const { id, lines } = await outboxed("2026-09-10");
    await db.expense.update({ where: { id }, data: { qbMatchState } });

    await expect(setHeldLineAccount(finance, id, lines[0], "62")).rejects.toMatchObject({
      status: 409,
      message: "already posted to QuickBooks; correct it there",
    });
    expect((await db.expenseLineItem.findUniqueOrThrow({ where: { id: lines[0] } })).manualQbAccount).toBe("60");
    expect(await db.expenseAuditLog.count({ where: { expenseId: id, action: "hold_account_set" } })).toBe(0);
  });

  it("allows and audits it before the expense is in QuickBooks", async () => {
    const { id, lines } = await outboxed("2026-09-10");
    await db.expense.update({ where: { id }, data: { qbMatchState: "POST_FAILED" } });

    await setHeldLineAccount(finance, id, lines[0], "62");
    expect((await db.expenseLineItem.findUniqueOrThrow({ where: { id: lines[0] } })).manualQbAccount).toBe("62");
    expect(await db.expenseAuditLog.count({ where: { expenseId: id, action: "hold_account_set" } })).toBe(1);
  });

  const postedAccounts = () => qbo.posts[0].body.Line.map((l) => l.AccountBasedExpenseLineDetail.AccountRef.value);

  it("the regular drain posts an account set after the processing commit", async () => {
    const { id, lines } = await outboxed("2026-09-10");
    await seedHold(id, lines[0]);

    await setHeldLineAccount(finance, id, lines[0], "62");

    expect(await drainExpenseOutbox()).toMatchObject({ posted: 1 });
    expect(postedAccounts()).toEqual(["62", "61"]);
  });

  it("a retry of a failed post uses an account set after the failure", async () => {
    const { id, lines } = await outboxed("2026-09-10");
    qbo.mode = "down";
    expect(await postExpenseToQb(ORG, id)).toBe("failed");
    qbo.mode = "ok";
    bindPorts({ catalog: catalogResolving({}), quickbooks: { posting: async () => posting() } });
    await db.expenseLineItem.update({ where: { id: lines[1] }, data: { manualQbAccount: "61" } });

    await setHeldLineAccount(finance, id, lines[0], "62");
    await retryStuckItem({ id, step: "QuickBooks posting" }, RETRIER);

    expect(postedAccounts()).toEqual(["62", "61"]);
  });

  it("finance's book it posts an account set while the expense is UNBOOKED", async () => {
    const { id, lines } = await outboxed("2026-09-10");
    await switchedOn(new Date(Date.now() + 60_000));
    qbo.closeDate = "2026-06-30";
    expect(await postExpenseToQb(ORG, id)).toBe("queued");

    await setHeldLineAccount(finance, id, lines[0], "62");
    await resubmitHeldExpense(finance, id);

    expect(postedAccounts()).toEqual(["62", "61"]);
  });

  it("a re-armed AMBIGUOUS expense posts an account set while it was parked", async () => {
    const { id, lines } = await outboxed("2026-09-10", { reimburseePersonId: 43 });
    expect(await postExpenseToQb(ORG, id)).toBe("queued");

    await setHeldLineAccount(finance, id, lines[0], "62");
    // What linking the reimbursee's Vendor leaves behind.
    await db.expenseReimburseeVendor.create({ data: { orgId: ORG, reimburseePersonId: 43, qbVendorId: VENDOR } });
    await db.expense.update({ where: { id }, data: { qbMatchState: "UNMATCHED" } });

    expect(await drainExpenseOutbox()).toMatchObject({ posted: 1 });
    expect(postedAccounts()).toEqual(["62", "61"]);
  });

  it("finance's retry posts an account set while the expense waited on finance", async () => {
    const { id, lines } = await outboxed("2026-09-10");
    await db.expense.update({ where: { id }, data: { qbMatchState: "NEEDS_FINANCE" } });
    bindPorts({ catalog: catalogResolving({}), quickbooks: { posting: async () => posting() } });
    await db.expenseLineItem.update({ where: { id: lines[1] }, data: { manualQbAccount: "61" } });

    await setHeldLineAccount(finance, id, lines[0], "62");
    await resubmitHeldExpense(finance, id);

    expect(postedAccounts()).toEqual(["62", "61"]);
  });

  it("leaves a line that never resolved unresolved, so processing still decides its account", async () => {
    const { id, lines } = await outboxed("2026-09-10");
    await db.expenseLineItem.update({ where: { id: lines[0] }, data: { resolvedQbAccount: null } });
    await seedHold(id, lines[0]);

    await setHeldLineAccount(finance, id, lines[0], "62");

    expect(await db.expenseLineItem.findUniqueOrThrow({ where: { id: lines[0] } })).toMatchObject({ manualQbAccount: "62", resolvedQbAccount: null });
    expect(await postExpenseToQb(ORG, id)).toBe("unpostable");
    expect(qbo.posts).toHaveLength(0);
  });

  it("refuses a resolved line with no hold on an expense not waiting on finance", async () => {
    const { id, lines } = await outboxed("2026-09-10");

    await expect(setHeldLineAccount(finance, id, lines[0], "62")).rejects.toMatchObject({ status: 409, message: expect.stringContaining("isn't held") });

    expect(await db.expenseLineItem.findUniqueOrThrow({ where: { id: lines[0] } })).toMatchObject({ manualQbAccount: "60", resolvedQbAccount: "60" });
    expect(await db.expenseAuditLog.count({ where: { expenseId: id, action: "hold_account_set" } })).toBe(0);
  });

  it("refuses a line whose hold is already resolved", async () => {
    const { id, lines } = await outboxed("2026-09-10");
    await db.expenseHold.create({ data: { orgId: ORG, expenseId: id, lineItemId: lines[0], reason: "NO_MATCH", matchedRows: "[]", status: "RESOLVED" } });

    await expect(setHeldLineAccount(finance, id, lines[0], "62")).rejects.toMatchObject({ status: 409, message: expect.stringContaining("isn't held") });
  });

  it("does not touch the line's account on a refused write", async () => {
    const { id, lines } = await outboxed("2026-09-10");
    await db.expense.update({ where: { id }, data: { qbMatchState: "CREATED" } });

    await expect(setHeldLineAccount(finance, id, lines[0], "62")).rejects.toMatchObject({ status: 409 });

    expect((await db.expenseLineItem.findUniqueOrThrow({ where: { id: lines[0] } })).resolvedQbAccount).toBe("60");
  });
});

describeDb("QB-2 posting — QuickBooks Class per line", () => {
  const classesOf = (n: number) => qbo.posts[n].body.Line.map((l) => l.AccountBasedExpenseLineDetail.ClassRef?.value);

  /** TEST_BUCKETS with bucket 100's Class taken away. */
  async function bucket100Unclassed() {
    const buckets = (await TEST_BUCKETS.list()).map((b) => (b.id === 100 ? { ...b, quickBooksClassId: null } : b));
    bindPorts({ budgetOwners: { list: async () => buckets }, quickbooks: { posting: async () => posting() } });
  }

  it("every Purchase and Bill line posts with its bucket's Class", async () => {
    await handMatched("2026-08-01");
    await db.expenseReimburseeVendor.create({ data: { orgId: ORG, reimburseePersonId: 42, qbVendorId: VENDOR } });
    const purchase = await outboxed("2026-09-10");
    const bill = await outboxed("2026-09-11", { reimburseePersonId: 42, buckets: [200, 7] });

    expect(await postExpenseToQb(ORG, purchase.id)).toBe("posted");
    expect(await postExpenseToQb(ORG, bill.id)).toBe("posted");
    expect(classesOf(0)).toEqual(["97", "9100"]);
    expect(qbo.posts[1].entity).toBe("Bill");
    expect(classesOf(1)).toEqual(["9200", "97"]);
  });

  it("each line posts with the Class of the bucket it is in now", async () => {
    await handMatched("2026-08-01");
    const { id, lines } = await outboxed("2026-09-10", { buckets: [null, null] });
    await seedApproval(id, lines[0], { budgetOwnerId: 101, status: "approved" });
    await seedApproval(id, lines[1], { budgetOwnerId: 200, status: "approved" });

    expect(await postExpenseToQb(ORG, id)).toBe("posted");
    expect(classesOf(0)).toEqual(["9101", "9200"]);
  });

  it("a line whose bucket has no Class is not posted: state stays postable, not stuck, no flag raised", async () => {
    await handMatched("2026-08-01");
    await bucket100Unclassed();
    const { id } = await outboxed("2026-09-10");

    expect(await drainExpenseOutbox()).toMatchObject({ posted: 0, failed: 0, no_class: 1 });
    expect(qbo.posts).toHaveLength(0);
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "UNMATCHED", qbTxnId: null, qbFirstFailedAt: null });
    expect(await db.expenseFlag.count({ where: { expenseId: id } })).toBe(0);
  });

  it("a stale claim on an unclassed expense is released to POST_FAILED and recorded", async () => {
    await handMatched("2026-08-01");
    await bucket100Unclassed();
    const { id } = await outboxed("2026-09-10");
    await db.expense.update({ where: { id }, data: { qbMatchState: "POSTING", qbClaimedAt: new Date(Date.now() - STALE_CLAIM_MS - 1000) } });

    expect(await drainExpenseOutbox()).toMatchObject({ no_class: 1 });
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "POST_FAILED", qbClaimedAt: null });
    expect(await db.expenseAuditLog.findFirstOrThrow({ where: { expenseId: id, action: "qb_post_failed" } })).toMatchObject({
      valueBefore: "POSTING",
      notes: "a line's bucket has no QuickBooks Class",
    });
  });

  it("a line with no bucket at all is not posted", async () => {
    await handMatched("2026-08-01");
    const { id } = await outboxed("2026-09-10", { buckets: [7, null] });

    expect(await postExpenseToQb(ORG, id)).toBe("no_class");
    expect(qbo.posts).toHaveLength(0);
  });

  it("an unclassed expense does not count toward the run cap, so the rest of the run still posts", async () => {
    await handMatched("2026-08-01");
    await bucket100Unclassed();
    const unclassed = await outboxed("2026-09-01");
    const classed = await outboxed("2026-09-10", { buckets: [7, 7] });

    expect(await drainExpenseOutbox()).toMatchObject({ posted: 1, no_class: 1, capped: null });
    expect((await expenseRow(unclassed.id)).qbMatchState).toBe("UNMATCHED");
    expect((await expenseRow(classed.id)).qbMatchState).toBe("CREATED");
  });

  it("setting the bucket's Class lets the next drain post it", async () => {
    await handMatched("2026-08-01");
    await bucket100Unclassed();
    const { id } = await outboxed("2026-09-10");
    expect(await drainExpenseOutbox()).toMatchObject({ no_class: 1 });
    expect(await drainExpenseOutbox()).toMatchObject({ no_class: 1 });

    bindQbo();
    expect(await drainExpenseOutbox()).toMatchObject({ posted: 1, no_class: 0 });
    expect(classesOf(0)).toEqual(["97", "9100"]);
    expect((await expenseRow(id)).qbMatchState).toBe("CREATED");
  });
});

describeDb("QB-2 posting — an expense whose own data cannot post", () => {
  const finance = principal(500, { isFinance: true });

  /** An outboxed expense with no lines, every other field ready to post. */
  async function outboxedWithoutLines(day: string) {
    const id = await seedExpense({ state: "qb_complete", receiptTotalCents: 0 });
    await db.expense.update({ where: { id }, data: { receiptDate: day, isTestData: true, vendorName: "TEST-Acme" } });
    await db.expenseEvent.create({ data: { orgId: ORG, expenseId: id } });
    return id;
  }

  async function withoutReceiptDate(day: string) {
    const { id } = await outboxed(day);
    await db.expense.update({ where: { id }, data: { receiptDate: null } });
    return id;
  }

  async function withUnresolvedLine(day: string) {
    const { id, lines } = await outboxed(day);
    await db.expenseLineItem.update({ where: { id: lines[0] }, data: { resolvedQbAccount: null } });
    return id;
  }

  it.each([
    ["no receipt date", withoutReceiptDate, "the expense has no receipt date"],
    ["no lines", outboxedWithoutLines, "the expense has no lines"],
    ["a line with no resolved account", withUnresolvedLine, "has no resolved QuickBooks account"],
  ] as const)("an expense with %s goes to finance at once, not stuck: the reason shown, nothing sent", async (_case, seed, reason) => {
    await handMatched("2026-08-01");
    const id = await seed("2026-09-10");

    expect(await postExpenseToQb(ORG, id)).toBe("unpostable");
    expect(qbo.posts).toHaveLength(0);
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "NEEDS_FINANCE", qbFirstFailedAt: null, qbClaimedAt: null });
    const audit = await db.expenseAuditLog.findFirstOrThrow({ where: { expenseId: id, action: "qb_needs_finance" } });
    expect(audit.notes).toContain(reason);
    const shown = (await expenseReasons(finance, id)).find((r) => r.code === "QB_POST_FAILED");
    expect(shown?.detail).toContain(reason);
  });

  it("several in a row leave the rest of the drain posting", async () => {
    await handMatched("2026-08-01");
    for (let d = 10; d < 13; d++) await withUnresolvedLine(`2026-09-${d}`);
    const good = await outboxed("2026-09-20");

    expect(await drainExpenseOutbox()).toMatchObject({ unpostable: 3, failed: 0, needs_finance: 0, posted: 1 });
    expect((await expenseRow(good.id)).qbMatchState).toBe("CREATED");
  });

  it("a field the gateway stripped is a failed post, stuck", async () => {
    await handMatched("2026-08-01");
    for (let d = 10; d < 14; d++) await outboxed(`2026-09-${d}`);
    const withoutDate: Outbound = (_surface, bag, send) => {
      const { receiptDate: _date, ...expense } = bag.Expense as Expense;
      return send({ ...bag, Expense: expense });
    };
    bindPorts({ quickbooks: { posting: async () => posting() }, outbound: withoutDate });

    expect(await drainExpenseOutbox()).toMatchObject({ failed: 4, unpostable: 0 });
    expect(qbo.posts).toHaveLength(0);
  });

  it("finance sets the line's account and retries: the expense posts", async () => {
    await handMatched("2026-08-01");
    const { id, lines } = await outboxed("2026-09-10");
    await db.expenseLineItem.update({ where: { id: lines[0] }, data: { resolvedQbAccount: null } });
    expect(await postExpenseToQb(ORG, id)).toBe("unpostable");
    bindPorts({ catalog: catalogResolving({}), quickbooks: { posting: async () => posting() } });
    await db.expenseLineItem.update({ where: { id: lines[1] }, data: { manualQbAccount: "61" } });

    await setHeldLineAccount(finance, id, lines[0], "62");
    await resubmitHeldExpense(finance, id);

    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "CREATED" });
    expect(qbo.posts[0].body.Line.map((l) => l.AccountBasedExpenseLineDetail.AccountRef.value)).toEqual(["62", "61"]);
  });
});

describeDb("QB closed books — book it", () => {
  const finance = principal(500, { isFinance: true });

  it("finance books an UNBOOKED expense: the app creates it, matching first", async () => {
    const { id } = await outboxed("2026-09-10");
    await switchedOn(new Date(Date.now() + 60_000));
    qbo.closeDate = "2026-06-30";
    expect(await postExpenseToQb(ORG, id)).toBe("queued");

    await resubmitHeldExpense(finance, id);

    expect(qbo.posts).toHaveLength(1);
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "CREATED", qbTxnId: qbo.purchases[0].Id });
    expect((await expenseRow(id)).qbCreateAttemptedAt).not.toBeNull();
    expect(await db.expenseAuditLog.count({ where: { expenseId: id, action: "qb_book_requested", userId: 500 } })).toBe(1);
  });

  it("an UNBOOKED expense dated the org day of an evening switch-on waits for finance, then books once", async () => {
    bindPorts({ orgDay: chicagoDay, quickbooks: { posting: async () => posting() } });
    await switchedOn(CHICAGO_EVENING);
    const { id } = await outboxed("2026-06-01");
    await db.expense.update({ where: { id }, data: { qbMatchState: "UNBOOKED" } });

    await drainExpenseOutbox();
    expect(qbo.posts).toHaveLength(0);
    await resubmitHeldExpense(finance, id);
    await drainExpenseOutbox();

    expect(qbo.posts).toHaveLength(1);
    expect((await expenseRow(id)).qbMatchState).toBe("CREATED");
  });

  it("refuses to book into closed books, and the expense stays UNBOOKED", async () => {
    const { id } = await outboxed("2026-09-10");
    await db.expense.update({ where: { id }, data: { qbMatchState: "UNBOOKED" } });
    qbo.closeDate = "2026-09-30";

    await expect(resubmitHeldExpense(finance, id)).rejects.toMatchObject({ status: 409 });
    expect(qbo.posts).toHaveLength(0);
    expect((await expenseRow(id)).qbMatchState).toBe("UNBOOKED");
  });

  it("refuses with no closing date while posting is off", async () => {
    await switchedOn(null);
    const { id } = await outboxed("2026-09-10");
    await db.expense.update({ where: { id }, data: { qbMatchState: "UNBOOKED" } });

    await expect(resubmitHeldExpense(finance, id)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("closing date") });
    expect(qbo.posts).toHaveLength(0);
  });

  it("answers 503 when the closing date cannot be read", async () => {
    const { id } = await outboxed("2026-09-10");
    await db.expense.update({ where: { id }, data: { qbMatchState: "UNBOOKED" } });
    qbo.mode = "down";

    await expect(resubmitHeldExpense(finance, id)).rejects.toMatchObject({ status: 503 });
  });

  it("still needs every sign-off", async () => {
    const { id, lines } = await outboxed("2026-09-10");
    await db.expense.update({ where: { id }, data: { qbMatchState: "UNBOOKED" } });
    await db.expenseLineSignoff.deleteMany({ where: { lineItemId: lines[0], seat: "TREASURER" } });

    await expect(resubmitHeldExpense(finance, id)).rejects.toMatchObject({ status: 409 });
    expect(qbo.posts).toHaveLength(0);
  });

  it("the drain never books an UNBOOKED expense on its own", async () => {
    const { id } = await outboxed("2026-09-10");
    await db.expense.update({ where: { id }, data: { qbMatchState: "UNBOOKED" } });

    expect(await drainExpenseOutbox()).toMatchObject({ posted: 0 });
    expect(qbo.posts).toHaveLength(0);
  });
});

describeDb("QB closed books — switch-on", () => {
  it("the first connected drain stamps switch-on once and never moves it", async () => {
    await db.expenseOrgSettings.deleteMany();
    const first = new Date("2026-10-01T00:00:00Z");
    await drainExpenseOutbox(first);
    await drainExpenseOutbox(new Date("2026-10-02T00:00:00Z"));

    expect((await db.expenseOrgSettings.findUniqueOrThrow({ where: { orgId: ORG } })).qbPostingOnAt).toEqual(first);
    expect(await db.expenseOrgSettingsChange.count({ where: { orgId: ORG } })).toBe(1);
  });

  it("an unbound drain switches nothing on", async () => {
    await db.expenseOrgSettings.deleteMany();
    bindPorts({});
    expect(await drainExpenseOutbox()).toBe("unbound");
    expect(await db.expenseOrgSettings.count()).toBe(0);
  });
});

describeDb("QB closed books — a create that may have landed", () => {
  it("marks the attempt only when the post may create", async () => {
    const { id } = await outboxed("2026-09-10");
    await switchedOn(new Date(Date.now() + 60_000));
    await postExpenseToQb(ORG, id);
    expect((await expenseRow(id)).qbCreateAttemptedAt).toBeNull();
  });

  it("an attempted expense whose entry finance re-dated out of the window is found by key, never booked twice", async () => {
    const { id } = await outboxed("2026-09-10");
    qbo.mode = "accept-then-drop";
    expect(await postExpenseToQb(ORG, id)).toBe("failed");
    qbo.purchases[0].TxnDate = "2026-11-30";

    qbo.mode = "ok";
    expect(await retryQbPost(ORG, id, RETRIER)).toBe("posted");
    expect(qbo.posts).toHaveLength(1);
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "CREATED", qbTxnId: qbo.purchases[0].Id });
  });

  /** An attempted expense whose created-since read answers `status`. */
  async function attemptedWithLookup(status: number) {
    const { id } = await outboxed("2026-09-10");
    qbo.mode = "accept-then-drop";
    await postExpenseToQb(ORG, id);
    qbo.mode = "ok";
    vi.mocked(fetch).mockImplementation(async (input, init) =>
      String(input).includes("CreateTime") ? new Response("{}", { status }) : qbo.handle(input, init),
    );
    return id;
  }

  it.each([400, 500, 401])("a retry whose created-since read fails with %i creates nothing and stays stuck from its first failure", async (status) => {
    const id = await attemptedWithLookup(status);
    const { qbFirstFailedAt } = await expenseRow(id);

    await expect(retryStuckItem({ id, step: "QuickBooks posting" }, RETRIER)).rejects.toMatchObject({ status: 503, message: expect.stringContaining("failed again") });

    expect(qbo.posts).toHaveLength(1);
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "NEEDS_FINANCE", qbFirstFailedAt, qbLastError: expect.stringContaining("the app may already have booked this expense") });
  });

  it("finance's match on an attempted expense links the app's own entry instead, and says so", async () => {
    const { id } = await outboxed("2026-09-10");
    qbo.mode = "accept-then-drop";
    await postExpenseToQb(ORG, id);
    const own = qbo.purchases[0].Id;
    await db.expense.update({ where: { id }, data: { qbMatchState: "UNBOOKED" } });

    await expect(matchExpenseToQb(principal(500, { isFinance: true }), id, "hand-1")).rejects.toMatchObject({
      status: 409,
      message: `Not matched: the app had already booked this expense as QuickBooks Purchase ${own}, and it is now linked to that entry`,
    });

    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "CREATED", qbTxnId: own, qbTxnEntity: "Purchase" });
    expect(await db.expenseQbClaim.count({ where: { orgId: ORG, qbTxnEntity: "Purchase", qbTxnId: own } })).toBe(1);
  });

  it("finance's match succeeds when they pick the app's own entry", async () => {
    const { id } = await outboxed("2026-09-10");
    qbo.mode = "accept-then-drop";
    await postExpenseToQb(ORG, id);
    const own = qbo.purchases[0].Id;
    await db.expense.update({ where: { id }, data: { qbMatchState: "UNBOOKED" } });

    await matchExpenseToQb(principal(500, { isFinance: true }), id, own);

    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "CREATED", qbTxnId: own, qbTxnEntity: "Purchase" });
  });

  it("finance's match does not link the app's own entry while a sign-off is missing", async () => {
    const { id, lines } = await outboxed("2026-09-10");
    qbo.mode = "accept-then-drop";
    await postExpenseToQb(ORG, id);
    await db.expense.update({ where: { id }, data: { qbMatchState: "UNBOOKED" } });
    await db.expenseLineSignoff.deleteMany({ where: { lineItemId: lines[0], seat: "TREASURER" } });

    await expect(matchExpenseToQb(principal(500, { isFinance: true }), id, "hand-1")).rejects.toMatchObject({ status: 409 });
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "UNBOOKED", qbTxnId: null });
    expect(await db.expenseQbClaim.count({ where: { orgId: ORG } })).toBe(0);
  });

  it("finance's match does not link the app's own entry while the expense's tax waits on finance", async () => {
    const { id } = await outboxed("2026-09-10");
    await db.expense.update({ where: { id }, data: { taxCents: 100 } });
    await db.expenseTaxApproval.create({ data: { expenseId: id, taxCents: 100, approvedByUserId: 3 } });
    qbo.mode = "accept-then-drop";
    await postExpenseToQb(ORG, id);
    await db.expense.update({ where: { id }, data: { qbMatchState: "UNBOOKED" } });
    await db.expenseTaxApproval.delete({ where: { expenseId: id } });

    await expect(matchExpenseToQb(principal(500, { isFinance: true }), id, "hand-1")).rejects.toMatchObject({ status: 409 });
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "UNBOOKED", qbTxnId: null });
    expect(await db.expenseQbClaim.count({ where: { orgId: ORG } })).toBe(0);

    await db.expenseTaxApproval.create({ data: { expenseId: id, taxCents: 100, approvedByUserId: 3 } });
    const own = qbo.purchases[0].Id;
    await expect(matchExpenseToQb(principal(500, { isFinance: true }), id, "hand-1")).rejects.toMatchObject({ status: 409, message: expect.stringContaining(own) });
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "CREATED", qbTxnId: own });
  });

  it("finance's match is refused while the app's own entry is held by another expense", async () => {
    const { id } = await outboxed("2026-09-10");
    qbo.mode = "accept-then-drop";
    await postExpenseToQb(ORG, id);
    const holder = await seedExpense({ state: "qb_complete", backfill: true });
    await db.expense.update({ where: { id: holder }, data: { qbTxnEntity: "Purchase", qbTxnId: qbo.purchases[0].Id } });

    await expect(matchExpenseToQb(principal(500, { isFinance: true }), id, "hand-1")).rejects.toMatchObject({ status: 409 });
    expect((await expenseRow(id)).qbTxnId).toBeNull();
  });

  describe("finance's skip", () => {
    const finance = principal(500, { isFinance: true });
    const unbooked = async (qbMatchState: ExpenseQbMatchState = "UNBOOKED") => {
      const { id } = await outboxed("2026-09-10");
      await db.expense.update({ where: { id }, data: { qbMatchState } });
      return id;
    };
    /** An expense whose create may have landed: the app's entry exists, and finance holds it again. */
    const attempted = async (qbMatchState: ExpenseQbMatchState = "UNBOOKED") => {
      const { id } = await outboxed("2026-09-10");
      qbo.mode = "accept-then-drop";
      await postExpenseToQb(ORG, id);
      qbo.mode = "ok";
      await db.expense.update({ where: { id }, data: { qbMatchState } });
      return id;
    };

    it.each(["UNBOOKED", "AMBIGUOUS", "NEEDS_FINANCE"] as const)("skips a %s expense, audited with who and why, and the drain never takes it", async (state) => {
      const id = await unbooked(state);

      await skipExpenseQb(finance, id, { basis: "booked_by_hand", reason: "  booked by hand in 2025  " });

      expect((await expenseRow(id)).qbMatchState).toBe("SKIPPED");
      expect(await db.expenseAuditLog.findFirst({ where: { expenseId: id, action: "qb_skipped" } })).toMatchObject({
        userId: 500, valueBefore: state, valueAfter: "SKIPPED:booked_by_hand", notes: "booked by hand in 2025",
      });
      await drainExpenseOutbox();
      expect(qbo.posts).toHaveLength(0);
      expect((await expenseRow(id)).qbMatchState).toBe("SKIPPED");
      await expect(matchExpenseToQb(finance, id, "hand-1")).rejects.toMatchObject({ status: 409 });
    });

    it.each(SKIP_BASES)("records the basis %s", async (basis) => {
      const id = await unbooked();
      await skipExpenseQb(finance, id, { basis, reason: "why" });
      expect((await expenseRow(id)).qbMatchState).toBe("SKIPPED");
      expect(await db.expenseAuditLog.findFirst({ where: { expenseId: id, action: "qb_skipped" } })).toMatchObject({ valueAfter: `SKIPPED:${basis}`, notes: "why" });
    });

    it("needs finance and a reason", async () => {
      const id = await unbooked();
      await expect(skipExpenseQb(principal(500), id, WHY)).rejects.toMatchObject({ status: 403 });
      await expect(skipExpenseQb(finance, id, { ...WHY, reason: "   " })).rejects.toMatchObject({ status: 400 });
      expect((await expenseRow(id)).qbMatchState).toBe("UNBOOKED");
    });

    it("refuses a conflicted party", async () => {
      const id = await unbooked();
      const { submitterId } = await expenseRow(id);
      for (const input of [WHY, CHECKED]) await expect(skipExpenseQb(principal(submitterId, { isFinance: true }), id, input)).rejects.toMatchObject({ status: 403 });
      expect((await expenseRow(id)).qbMatchState).toBe("UNBOOKED");
    });

    it.each(["UNMATCHED", "POST_FAILED", "POSTING", "CREATED", "MATCHED", "SKIPPED"] as const)("refuses a %s expense", async (state) => {
      const id = await unbooked(state);
      await expect(skipExpenseQb(finance, id, WHY)).rejects.toMatchObject({ status: 409 });
      expect((await expenseRow(id)).qbMatchState).toBe(state);
    });

    it.each([["", WHY], [", even once finance confirmed they checked", CHECKED]] as const)("links the app's own entry instead of skipping, and says so%s", async (_when, input) => {
      const id = await attempted();
      const own = qbo.purchases[0].Id;

      await expect(skipExpenseQb(finance, id, input)).rejects.toMatchObject({ status: 409, message: expect.stringContaining(own) });

      expect(await expenseRow(id)).toMatchObject({ qbMatchState: "CREATED", qbTxnId: own });
      expect(await db.expenseAuditLog.count({ where: { expenseId: id, action: "qb_skipped" } })).toBe(0);
    });

    it("skips an attempted expense when no entry of its own is found", async () => {
      const id = await attempted();
      qbo.purchases = [];
      await skipExpenseQb(finance, id, WHY);
      expect((await expenseRow(id)).qbMatchState).toBe("SKIPPED");
    });

    /** Each way the app can't tell whether it booked the expense, and the status it answers. */
    const CANNOT_TELL: [string, number, () => void][] = [
      ["the lookup fails", 503, () => { qbo.mode = "down"; }],
      ["QuickBooks is not connected", 503, () => bindPorts({ quickbooks: { posting: async () => null } })],
      ["the QuickBooks login was revoked", 503, () => bindPorts({ quickbooks: { posting: async () => { throw new Error("invalid_grant"); } } })],
      ["two entries carry its key", 409, () => {
        const second = { ...qbo.purchases[0], Id: "7777" };
        qbo.purchases.push(second);
        qbo.createdAt.set(second.Id, new Date());
      }],
    ];

    it.each(CANNOT_TELL)("when %s, refuses with the unsure code, then skips once finance confirms they checked", async (_case, status, breakIt) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const id = await attempted();
      breakIt();
      const refusal = await skipExpenseQb(finance, id, WHY).then(() => null, (err: unknown) => err);
      expect(refusal).toMatchObject({ status, code: QUICKBOOKS_UNSURE });
      expect((await expenseRow(id)).qbMatchState).toBe("UNBOOKED");

      await skipExpenseQb(finance, id, CHECKED);

      expect(await expenseRow(id)).toMatchObject({ qbMatchState: "SKIPPED", qbTxnId: null });
      const audit = await db.expenseAuditLog.findFirstOrThrow({ where: { expenseId: id, action: "qb_skipped" } });
      expect(audit).toMatchObject({ valueAfter: "SKIPPED:booked_by_hand", notes: `why; checkedQuickBooks: ${refusal instanceof Error ? refusal.message : ""}` });
    });

    it("refuses when the app's own entry is held by another expense", async () => {
      const id = await attempted();
      const holder = await seedExpense({ state: "qb_complete", backfill: true });
      await db.expense.update({ where: { id: holder }, data: { qbTxnEntity: "Purchase", qbTxnId: qbo.purchases[0].Id } });
      await expect(skipExpenseQb(finance, id, WHY)).rejects.toMatchObject({ status: 409, code: QUICKBOOKS_UNSURE });
      expect((await expenseRow(id)).qbMatchState).toBe("UNBOOKED");
    });

    it("refuses without linking the app's own entry while the expense's tax waits on finance", async () => {
      const { id } = await outboxed("2026-09-10");
      await db.expense.update({ where: { id }, data: { taxCents: 100 } });
      await db.expenseTaxApproval.create({ data: { expenseId: id, taxCents: 100, approvedByUserId: 3 } });
      qbo.mode = "accept-then-drop";
      await postExpenseToQb(ORG, id);
      qbo.mode = "ok";
      await db.expense.update({ where: { id }, data: { qbMatchState: "UNBOOKED" } });
      await db.expenseTaxApproval.delete({ where: { expenseId: id } });

      await expect(skipExpenseQb(finance, id, CHECKED)).rejects.toMatchObject({ status: 409, message: "The expense's tax waits on finance; approve the tax first" });
      expect(await expenseRow(id)).toMatchObject({ qbMatchState: "UNBOOKED", qbTxnId: null });
      expect(await db.expenseAuditLog.count({ where: { expenseId: id, action: "qb_skipped" } })).toBe(0);
    });

    it("refuses when a create attempt moved the expense while finance's lookup ran", async () => {
      const id = await attempted("NEEDS_FINANCE");
      qbo.purchases = [];
      let release = () => {};
      qbo.gate = new Promise((resolve) => { release = resolve; });
      // The attempt above already called fetch; only a call after this clear is the skip's lookup.
      vi.mocked(fetch).mockClear();
      const skipping = skipExpenseQb(finance, id, CHECKED);
      await untilFetched();

      // A failed post meanwhile writes its audit row and leaves the state as it was.
      await db.expenseAuditLog.create({ data: { expenseId: id, userId: 0, action: "qb_needs_finance", notes: "timeout" } });
      release();

      await expect(skipping).rejects.toMatchObject({ status: 409 });
      expect((await expenseRow(id)).qbMatchState).toBe("NEEDS_FINANCE");
    });

    it("closes an open held review, so the expense leaves the queue", async () => {
      const id = await unbooked();
      await db.expenseFlag.create({ data: { orgId: ORG, expenseId: id, kind: "QB_POST_HELD", audience: "FINANCE", detail: "dated in closed books" } });

      await skipExpenseQb(finance, id, WHY);

      expect((await db.expenseFlag.findFirstOrThrow({ where: { expenseId: id, kind: "QB_POST_HELD" } })).notes).toBe(SKIPPED_CHECK_OFF);
      expect(await expenseReasons(finance, id)).toEqual([]);
    });
  });

  describe("finance settles an expense that could not be prepared", () => {
    const finance = principal(500, { isFinance: true });
    const REIMBURSEE = 42;
    const mail = vi.fn<OutcomeMail["post"]>();
    beforeEach(() => mail.mockReset().mockResolvedValue(undefined));

    /** A signed $5 expense stuck in qb_error with an open account hold; the ports it needs are bound. */
    async function unprepared(needsReimbursement = false) {
      const bill = { id: "hand-1", txnDate: "2026-09-10", totalCents: 500, accountRef: PAYMENT_ACCOUNT, vendorRef: VENDOR };
      bindPorts({
        outcomeMail: { post: mail },
        quickbooks: {
          posting: async () => posting(),
          reader: { ...inertQbReader, purchasesBetween: async () => [bill], billsBetween: async () => [bill] },
          refs: { paymentAccountId: async () => PAYMENT_ACCOUNT, vendorIdFor: async () => VENDOR },
        },
      });
      const id = await seedExpense({ state: "qb_error", receiptTotalCents: 500, needsReimbursement, reimburseePersonId: needsReimbursement ? REIMBURSEE : undefined });
      await db.expense.update({ where: { id }, data: { receiptDate: "2026-09-10", isTestData: true, vendorName: "TEST-Acme", qbFirstFailedAt: new Date(), qbLastError: "catalog down" } });
      const line = await seedLineItem(id, { manualQbAccount: "60", totalPriceCents: 500 });
      await seedApproval(id, line, { budgetOwnerId: 7, status: "approved" });
      await seedHold(id, line);
      await signAllLines(id);
      expect(await stuckItems()).toHaveLength(1);
      return id;
    }

    /** Settled: off the Problems list and finance's queue, and no retry, resubmit or drain books it. */
    async function expectSettled(id: string, qbMatchState: string) {
      const settled = { state: "qb_complete", qbMatchState, qbFirstFailedAt: null, qbLastError: null, qbFaultText: null };
      expect(await expenseRow(id)).toMatchObject(settled);
      expect(await stuckItems()).toEqual([]);
      expect(await expenseReasons(finance, id)).toEqual([]);
      expect(await db.expenseHold.count({ where: { expenseId: id, status: "PENDING" } })).toBe(0);

      await checkAndProcessExpense(ORG, id, RETRIER);
      await resubmitHeldExpense(finance, id);
      await expect(retryStuckItem({ id, step: "QuickBooks processing" }, RETRIER)).rejects.toMatchObject({ status: 404 });
      expect(await retryQbPost(ORG, id, RETRIER)).toBe(false);
      await drainExpenseOutbox();
      expect(qbo.posts).toHaveLength(0);
      expect(await expenseRow(id)).toMatchObject(settled);
    }

    it("by a match", async () => {
      const id = await unprepared();
      await matchExpenseToQb(finance, id, "hand-1");
      expect((await expenseRow(id)).qbTxnId).toBe("hand-1");
      await expectSettled(id, "MATCHED");
    });

    it.each(SKIP_BASES)("by a skip as %s, with no look at QuickBooks when nothing was sent", async (basis) => {
      const id = await unprepared();
      await skipExpenseQb(finance, id, { basis, reason: "why" });
      expect(fetch).not.toHaveBeenCalled();
      await expectSettled(id, "SKIPPED");
    });

    it.each(["match", "skip"] as const)("by linking the app's own entry in place of a %s, when a create may have landed", async (action) => {
      const id = await unprepared();
      await db.expense.update({ where: { id }, data: { qbCreateAttemptedAt: new Date(Date.now() - 60_000) } });
      qbo.purchases.push({ Id: "5000", TxnDate: "2026-09-10", TotalAmt: 5, PrivateNote: `[checkin:${qbKey("expense", id)}]` });
      qbo.createdAt.set("5000", new Date());

      const acting = action === "match" ? matchExpenseToQb(finance, id, "hand-1") : skipExpenseQb(finance, id, CHECKED);
      await expect(acting).rejects.toMatchObject({ status: 409, message: expect.stringContaining("5000") });

      expect((await expenseRow(id)).qbTxnId).toBe("5000");
      await expectSettled(id, "CREATED");
    });

    it("refuses a conflicted party and an expense a retry moved, changing nothing", async () => {
      const id = await unprepared();
      const { submitterId } = await expenseRow(id);
      await expect(skipExpenseQb(principal(submitterId, { isFinance: true }), id, CHECKED)).rejects.toMatchObject({ status: 403 });
      expect((await expenseRow(id)).state).toBe("qb_error");

      await db.expense.update({ where: { id }, data: { qbCreateAttemptedAt: new Date() } });
      let release = () => {};
      qbo.gate = new Promise((resolve) => { release = resolve; });
      vi.mocked(fetch).mockClear();
      const skipping = skipExpenseQb(finance, id, WHY);
      await untilFetched();
      await placeIn(id, "qb_pending");
      release();
      await expect(skipping).rejects.toMatchObject({ status: 409 });
      expect(await expenseRow(id)).toMatchObject({ state: "qb_pending", qbMatchState: "UNMATCHED" });
    });

    it.each([
      ["a match", 2, (id: string) => matchExpenseToQb(finance, id, "hand-1")],
      ["a skip as booked by hand", 2, (id: string) => skipExpenseQb(finance, id, WHY)],
      ["a skip as not to be booked", 0, (id: string) => skipExpenseQb(finance, id, { basis: "not_to_book", reason: "why" })],
    ] as const)("%s of a reimbursement sends %i outcome emails and leaves none owed", async (_how, sent, settle) => {
      const id = await unprepared(true);
      await settle(id);
      expect(mail.mock.calls.map(([notice, to]) => [notice.outcome, to])).toEqual((["uploader", "reimbursee"] as const).slice(0, sent).map((to) => ["reimbursement_complete", to]));
      expect(await sweepOutcomeNotices()).toEqual({ handedOver: 0, failed: 0 });
      expect(mail).toHaveBeenCalledTimes(sent);
      expect(await stuckItems()).toEqual([]);
    });
  });

  it("a post that lost its claim after creating raises a duplicate-to-void review with the entry's id", async () => {
    const { id } = await outboxed("2026-09-10");
    let release!: () => void;
    qbo.gate = new Promise((r) => { release = r; });
    const post = postExpenseToQb(ORG, id, { close: { ok: true, date: null } });
    await untilFetched();
    // Another worker took the claim over meanwhile.
    await db.expense.update({ where: { id }, data: { qbClaimedAt: new Date(Date.now() + 1000) } });
    qbo.gate = null;
    release();

    expect(await post).toBe("waiting");
    const flag = await db.expenseFlag.findFirstOrThrow({ where: { expenseId: id, kind: "QB_DUPLICATE_TO_VOID" } });
    expect(flag.detail).toContain(`Purchase ${qbo.purchases[0].Id}`);
  });
});

describeDb("QB closed books — daily orphan sweep", () => {
  it("raises a duplicate-to-void review once for an app entry its expense does not hold", async () => {
    const { id } = await outboxed("2026-09-10");
    qbo.mode = "accept-then-drop";
    await postExpenseToQb(ORG, id);
    qbo.mode = "ok";
    await db.expense.update({ where: { id }, data: { qbMatchState: "NEEDS_FINANCE" } });

    expect(await sweepExpenseQbStrays(ORG, posting())).toEqual({ entries: 1, flagged: 1, full: false });
    expect(await sweepExpenseQbStrays(ORG, posting())).toEqual({ entries: 1, flagged: 0, full: false });
    const flag = await db.expenseFlag.findFirstOrThrow({ where: { expenseId: id, kind: "QB_DUPLICATE_TO_VOID" } });
    expect(flag.detail).toBe(`QuickBooks Purchase ${qbo.purchases[0].Id} carries this expense's key but is not linked to it; void it or link it`);
  });

  it("does not ask finance to link an entry of a skipped expense", async () => {
    const { id } = await outboxed("2026-09-10");
    qbo.mode = "accept-then-drop";
    await postExpenseToQb(ORG, id);
    qbo.mode = "ok";
    await db.expense.update({ where: { id }, data: { qbMatchState: "SKIPPED" } });

    expect(await sweepExpenseQbStrays(ORG, posting())).toMatchObject({ flagged: 1 });
    const flag = await db.expenseFlag.findFirstOrThrow({ where: { expenseId: id, kind: "QB_DUPLICATE_TO_VOID" } });
    expect(flag.detail).toMatch(/not linked to it; void it, or leave it if it is the real entry$/);
  });

  /** Checks off the expense's duplicate-to-void review as finance would. */
  const checkOffStray = (expenseId: string) =>
    db.expenseFlag.updateMany({ where: { expenseId, kind: "QB_DUPLICATE_TO_VOID" }, data: { checkedOffAt: new Date(), checkedOffByUserId: 3 } });

  it("an answered stray stays answered, and two strays on one expense do not take turns reopening it", async () => {
    const { id } = await outboxed("2026-09-10");
    qbo.mode = "accept-then-drop";
    await postExpenseToQb(ORG, id);
    qbo.mode = "ok";
    await db.expense.update({ where: { id }, data: { qbMatchState: "NEEDS_FINANCE" } });
    const [first] = qbo.purchases;
    expect(await sweepExpenseQbStrays(ORG, posting())).toMatchObject({ flagged: 1 });
    await checkOffStray(id);

    qbo.purchases.push({ ...first, Id: "7001" });
    qbo.createdAt.set("7001", new Date());
    expect(await sweepExpenseQbStrays(ORG, posting())).toMatchObject({ entries: 2, flagged: 1 });
    await checkOffStray(id);

    expect(await sweepExpenseQbStrays(ORG, posting())).toMatchObject({ entries: 2, flagged: 0 });
    expect(await sweepExpenseQbStrays(ORG, posting())).toMatchObject({ entries: 2, flagged: 0 });
    const flag = await db.expenseFlag.findFirstOrThrow({ where: { expenseId: id, kind: "QB_DUPLICATE_TO_VOID" } });
    expect(flag.checkedOffAt).not.toBeNull();
    expect(JSON.parse(flag.observed ?? "[]")).toEqual([`Purchase:${first.Id}`, "Purchase:7001"]);
  });

  it("a stray the post already raised is not raised again, before or after finance checks it off", async () => {
    await handMatched("2026-08-01");
    const { id } = await outboxed("2026-09-10");
    await db.expenseQbClaim.create({ data: { orgId: ORG, qbTxnEntity: "Purchase", qbTxnId: "5000" } });
    expect(await postExpenseToQb(ORG, id)).toBe("queued");

    expect(await sweepExpenseQbStrays(ORG, posting())).toMatchObject({ entries: 1, flagged: 0 });
    await checkOffStray(id);
    expect(await sweepExpenseQbStrays(ORG, posting())).toMatchObject({ entries: 1, flagged: 0 });
    expect((await db.expenseFlag.findFirstOrThrow({ where: { expenseId: id, kind: "QB_DUPLICATE_TO_VOID" } })).checkedOffAt).not.toBeNull();
  });

  it("a second stray while the review is open joins its detail", async () => {
    const { id } = await outboxed("2026-09-10");
    qbo.mode = "accept-then-drop";
    await postExpenseToQb(ORG, id);
    qbo.mode = "ok";
    await db.expense.update({ where: { id }, data: { qbMatchState: "NEEDS_FINANCE" } });
    qbo.purchases.push({ ...qbo.purchases[0], Id: "7001" });
    qbo.createdAt.set("7001", new Date());

    expect(await sweepExpenseQbStrays(ORG, posting())).toMatchObject({ flagged: 2 });
    const flag = await db.expenseFlag.findFirstOrThrow({ where: { expenseId: id, kind: "QB_DUPLICATE_TO_VOID" } });
    expect(flag.detail).toContain(`Purchase ${qbo.purchases[0].Id} `);
    expect(flag.detail).toContain("Purchase 7001 ");
  });

  it("alerts finance once when a read reaches its cap, and a failed alert does not stop the sweep", async () => {
    const { id } = await outboxed("2026-09-10");
    await postExpenseToQb(ORG, id);
    const attempted = (await expenseRow(id)).qbCreateAttemptedAt;
    for (let i = 0; i < 10_000; i++) {
      qbo.purchases.push({ Id: `h${i}`, TxnDate: "2026-10-01", TotalAmt: 1, AccountRef: { value: PAYMENT_ACCOUNT } });
      qbo.createdAt.set(`h${i}`, new Date());
    }

    expect(await sweepExpenseQbStrays(ORG, posting())).toMatchObject({ full: true, flagged: 0 });
    expect(sweepAlerts).toEqual([{ orgId: ORG, since: attempted }]);

    const failing = { ...posting(), sweepIncomplete: async () => { throw new Error("SES down"); } };
    expect(await sweepExpenseQbStrays(ORG, failing)).toMatchObject({ full: true, flagged: 0 });
  });

  it("reports nothing for an entry its expense holds, and runs at the end of the drain", async () => {
    await outboxed("2026-09-10");
    expect(await drainExpenseOutbox()).toMatchObject({ posted: 1, sweep: { entries: 1, flagged: 0, full: false } });
  });

  it("reads nothing when no expense was attempted", async () => {
    expect(await sweepExpenseQbStrays(ORG, posting())).toEqual({ entries: 0, flagged: 0, full: false });
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });
});

describeDb("QB posting — an entry finance voided", () => {
  const finance = principal(500, { isFinance: true });

  /** An attempted expense whose create landed but never settled: QuickBooks holds its keyed entry. */
  const landed = async (amounts?: [number, number]) => {
    const { id } = await outboxed("2026-09-10", { amounts });
    qbo.mode = "accept-then-drop";
    expect(await postExpenseToQb(ORG, id)).toBe("failed");
    qbo.mode = "ok";
    return { id, first: qbo.purchases[0] };
  };
  /** QuickBooks keeps a voided entry's memo, at a zero total. */
  const voidEntry = (entry: QboPurchase) => void (entry.TotalAmt = 0);
  const secondKeyedEntry = (entry: QboPurchase) => {
    const copy = { ...entry, Id: "7001" };
    qbo.purchases.push(copy);
    qbo.createdAt.set(copy.Id, new Date());
    return copy;
  };

  it("books a replacement when the only keyed entry was voided, and never links the voided one", async () => {
    const { id, first } = await landed();
    voidEntry(first);

    expect(await retryQbPost(ORG, id, RETRIER)).toBe("posted");

    expect(qbo.posts).toHaveLength(2);
    const replacement = qbo.purchases[1];
    expect(replacement.Id).not.toBe(first.Id);
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "CREATED", qbTxnId: replacement.Id });
    expect(await sweepExpenseQbStrays(ORG, posting())).toMatchObject({ flagged: 0 });
  });

  it("links the live entry when one of two keyed entries was voided", async () => {
    const { id, first } = await landed();
    const live = secondKeyedEntry(first);
    voidEntry(first);

    expect(await retryQbPost(ORG, id, RETRIER)).toBe("posted");

    expect(qbo.posts).toHaveLength(1);
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "CREATED", qbTxnId: live.Id });
  });

  it("two live keyed entries still go to finance", async () => {
    const { id, first } = await landed();
    secondKeyedEntry(first);

    expect(await retryQbPost(ORG, id, RETRIER)).toBe("needs_finance");
    expect(qbo.posts).toHaveLength(1);
    expect((await expenseRow(id)).qbMatchState).toBe("NEEDS_FINANCE");
  });

  it("finance's match links the live entry of an expense stuck on two keyed entries once one is voided", async () => {
    const { id, first } = await landed();
    const live = secondKeyedEntry(first);
    expect(await retryQbPost(ORG, id, RETRIER)).toBe("needs_finance");
    voidEntry(first);

    await expect(matchExpenseToQb(finance, id, "hand-1")).rejects.toMatchObject({ status: 409, message: expect.stringContaining(live.Id) });

    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "CREATED", qbTxnId: live.Id });
  });

  it("finance may skip an expense whose only keyed entry was voided", async () => {
    const { id, first } = await landed();
    await db.expense.update({ where: { id }, data: { qbMatchState: "NEEDS_FINANCE" } });
    voidEntry(first);

    await skipExpenseQb(finance, id, WHY);

    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "SKIPPED", qbTxnId: null });
  });

  it("the sweep raises nothing for a voided entry", async () => {
    const { id, first } = await landed();
    await db.expense.update({ where: { id }, data: { qbMatchState: "NEEDS_FINANCE" } });
    voidEntry(first);

    expect(await sweepExpenseQbStrays(ORG, posting())).toEqual({ entries: 1, flagged: 0, full: false });
    expect(await db.expenseFlag.count({ where: { expenseId: id, kind: "QB_DUPLICATE_TO_VOID" } })).toBe(0);
  });

  it("a $0 expense's retry links its own $0 entry, never a second booking", async () => {
    const { id, first } = await landed([0, 0]);

    expect(await retryQbPost(ORG, id, RETRIER)).toBe("posted");

    expect(qbo.posts).toHaveLength(1);
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "CREATED", qbTxnId: first.Id });
  });
});

describeDb("QB-2 posting — a QuickBooks throttle", () => {
  /** QuickBooks answers every create with 429, even after the client's own retry. */
  const throttleCreates = () =>
    vi.mocked(fetch).mockImplementation(async (input, init) =>
      init?.method === "POST" ? new Response("", { status: 429, headers: { "Retry-After": "0" } }) : qbo.handle(input, init),
    );

  it("leaves the expense as it was: no NEEDS_FINANCE, no failure recorded, and the next post books it", async () => {
    await handMatched("2026-08-01");
    const { id } = await outboxed("2026-09-10");
    throttleCreates();

    expect(await postExpenseToQb(ORG, id)).toBe("throttled");
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "UNMATCHED", qbClaimedAt: null, qbFirstFailedAt: null, qbLastError: null });
    expect(await db.expenseAuditLog.count({ where: { expenseId: id, action: "qb_needs_finance" } })).toBe(0);

    vi.mocked(fetch).mockImplementation(qbo.handle);
    expect(await postExpenseToQb(ORG, id)).toBe("posted");
    expect(qbo.posts).toHaveLength(1);
  });

  it("tries a throttled expense once more, ends the drain at the second throttle; the rest wait for the next run untouched", async () => {
    await handMatched("2026-08-01");
    const ids = [await outboxed("2026-09-10"), await outboxed("2026-09-11"), await outboxed("2026-09-12")].map((o) => o.id);
    throttleCreates();

    expect(await drainExpenseOutbox()).toMatchObject({ throttled: 2, failed: 0, posted: 0 });
    expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(4);
    for (const id of ids) expect(await expenseRow(id)).toMatchObject({ qbMatchState: "UNMATCHED", qbFirstFailedAt: null });

    vi.mocked(fetch).mockImplementation(qbo.handle);
    expect(await drainExpenseOutbox()).toMatchObject({ throttled: 0, posted: 3 });
  });

  it("a throttled retry answers 503 and keeps the first failure time; the expense waits for the drain", async () => {
    await handMatched("2026-08-01");
    const { id } = await outboxed("2026-09-10");
    qbo.mode = "down";
    expect(await postExpenseToQb(ORG, id)).toBe("failed");
    const { qbFirstFailedAt } = await expenseRow(id);
    qbo.mode = "ok";
    throttleCreates();

    await expect(retryStuckItem({ id, step: "QuickBooks posting" }, RETRIER)).rejects.toMatchObject({ status: 503, message: expect.stringContaining("slow down") });
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "POST_FAILED", qbFirstFailedAt, qbClaimedAt: null });
  });
});

describeDb("QB-2 posting — one retry for a transient failure", () => {
  const neededFinance = (id: string) => db.expenseAuditLog.count({ where: { expenseId: id, action: "qb_needs_finance" } });

  it("a drain's outage leaves the expense for the next run, which posts it; finance never sees it", async () => {
    await handMatched("2026-08-01");
    const { id } = await outboxed("2026-09-10");
    qbo.mode = "down";

    expect(await drainExpenseOutbox()).toMatchObject({ waiting: 1, failed: 0 });
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "UNMATCHED", qbClaimedAt: null, qbTransientFailures: 1, qbFirstFailedAt: null, qbLastError: null });
    expect((await expenseReasons(principal(500, { isFinance: true }), id)).map((r) => r.code)).not.toContain("QB_POST_FAILED");

    qbo.mode = "ok";
    expect(await drainExpenseOutbox()).toMatchObject({ posted: 1 });
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "CREATED", qbTransientFailures: 0 });
    expect(await neededFinance(id)).toBe(0);
  });

  it("a second outage on the retry sends the expense to finance", async () => {
    await handMatched("2026-08-01");
    const { id } = await outboxed("2026-09-10");
    qbo.mode = "down";

    expect(await drainExpenseOutbox()).toMatchObject({ waiting: 1 });
    expect(await drainExpenseOutbox()).toMatchObject({ failed: 1 });
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "NEEDS_FINANCE", qbFirstFailedAt: expect.any(Date), qbLastError: "QuickBooks refused: code 3100 (request tid)" });
    expect(await neededFinance(id)).toBe(1);
  });

  it("a refusal goes to finance on the first run, with no retry", async () => {
    const { id } = await outboxed("2026-09-10");
    await db.expenseLineItem.updateMany({ where: { expenseId: id }, data: { resolvedQbAccount: UNKNOWN_ACCOUNT } });

    expect(await drainExpenseOutbox()).toMatchObject({ failed: 1, waiting: 0 });
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "NEEDS_FINANCE", qbTransientFailures: 0 });
  });

  it("a create QuickBooks applied but never answered is found by key on the retry, never booked twice", async () => {
    const { id } = await outboxed("2026-09-10");
    qbo.mode = "accept-then-drop";

    expect(await drainExpenseOutbox()).toMatchObject({ waiting: 1 });
    expect(qbo.purchases).toHaveLength(1);
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "UNMATCHED", qbCreateAttemptedAt: expect.any(Date), qbTransientFailures: 1 });

    qbo.mode = "ok";
    expect(await drainExpenseOutbox()).toMatchObject({ posted: 1 });
    expect(qbo.posts).toHaveLength(1);
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "CREATED", qbTxnId: qbo.purchases[0].Id });
  });

  it("finance's retry gets no automatic one: an outage answers at once", async () => {
    await handMatched("2026-08-01");
    const { id } = await outboxed("2026-09-10");
    qbo.mode = "down";
    expect(await postExpenseToQb(ORG, id)).toBe("failed");
    expect(await retryQbPost(ORG, id, RETRIER)).toBe("failed");
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "NEEDS_FINANCE", qbTransientFailures: 0 });
  });

  it("finance's retry that the drain finishes gives the drain its retry again", async () => {
    await handMatched("2026-08-01");
    const { id } = await outboxed("2026-09-10");
    qbo.mode = "down";
    await drainExpenseOutbox();
    await drainExpenseOutbox();
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "NEEDS_FINANCE", qbTransientFailures: 1 });

    await createdAt(2, new Date());
    const limit = (qbMaxCreatesPerDay: number) => db.expenseOrgSettings.upsert({ where: { orgId: ORG }, create: { orgId: ORG, qbMaxCreatesPerDay }, update: { qbMaxCreatesPerDay } });
    await limit(2);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await retryQbPost(ORG, id, RETRIER)).toBe("waiting");
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "POST_FAILED", qbTransientFailures: 0 });

    await limit(10);
    expect(await drainExpenseOutbox()).toMatchObject({ waiting: 1, failed: 0 });
  });

  it("a build that fails reading the app's own records goes to finance with no retry", async () => {
    await handMatched("2026-08-01");
    const { id } = await outboxed("2026-09-10");
    const busy: Outbound = () => Promise.reject(new ServiceError(503, "busy"));
    bindPorts({ quickbooks: { posting: async () => posting() }, outbound: busy });

    expect(await drainExpenseOutbox()).toMatchObject({ failed: 1, waiting: 0 });
    expect(qbo.posts).toHaveLength(0);
    expect(await expenseRow(id)).toMatchObject({ qbMatchState: "NEEDS_FINANCE", qbTransientFailures: 0 });
  });
});

describeDb("QB-2 posting — oldest first, and what still waits", () => {
  it("a capped run posts the oldest receipt first, whatever order the expenses arrived in", async () => {
    await db.expenseOrgSettings.update({ where: { orgId: ORG }, data: { qbMaxCreatesPerRun: 1 } });
    const newer = await outboxed("2026-09-11");
    const older = await outboxed("2026-09-10");

    expect(await drainExpenseOutbox()).toMatchObject({ posted: 1, capped: "count" });
    expect((await expenseRow(older.id)).qbMatchState).toBe("CREATED");
    expect((await expenseRow(newer.id)).qbMatchState).toBe("UNMATCHED");
  });

  it("lists each expense the drain will create, ready from its outbox entry; unbooked, test-gated, posted and match-only ones are left out", async () => {
    const waiting = await outboxed("2026-09-10");
    const readyAt = new Date("2026-09-12T08:00:00Z");
    await db.expenseEvent.updateMany({ where: { expenseId: waiting.id }, data: { createdAt: readyAt } });
    const failed = await outboxed("2026-09-10");
    const failedReadyAt = new Date("2026-09-11T08:00:00Z");
    await db.expenseEvent.updateMany({ where: { expenseId: failed.id }, data: { createdAt: failedReadyAt } });
    await db.expense.update({ where: { id: failed.id }, data: { qbMatchState: "POST_FAILED" } });
    for (const qbMatchState of ["UNBOOKED", "TEST_DATA_REFUSED", "NOT_TEST_DATA"] as const) {
      const { id } = await outboxed("2026-09-10");
      await db.expense.update({ where: { id }, data: { qbMatchState } });
    }
    const posted = await outboxed("2026-09-10");
    expect(await postExpenseToQb(ORG, posted.id)).toBe("posted");
    const matchOnly = await outboxed("2026-09-10");
    await db.expense.update({ where: { id: matchOnly.id }, data: { submittedAt: new Date("2025-12-01T00:00:00Z") } });

    const listed = await expenseWaitingToPost(ORG);
    expect(listed).toHaveLength(2);
    expect(listed).toEqual(expect.arrayContaining([{ id: waiting.id, readyAt }, { id: failed.id, readyAt: failedReadyAt }]));
  });

  it("lists nothing while the lane is off", async () => {
    await switchedOn(null);
    await outboxed("2026-09-10");

    expect(await expenseWaitingToPost(ORG)).toEqual([]);
  });
});
