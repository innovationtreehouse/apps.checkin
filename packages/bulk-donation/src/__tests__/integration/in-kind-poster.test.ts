/**
 * The in-kind drain: an accepted gift that waits on nothing but booking becomes one QuickBooks
 * JournalEntry, through the real QuickBooksClient over an in-memory company, unless finance's
 * clearing-account pair is found first. Nothing books on or before the books closing date.
 * Finance books, skips or matches by id what the drain hands over.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { MAX_DRIFT_CHECKS_PER_RUN, Pacer, QUICKBOOKS_UNSURE, QboThrottledError, QuickBooksClient, STALE_CLAIM_MS, appKeyOf, type BooksMapRole, type QboAccount, type QboDeposit, type QboJournalEntry, type QboPurchase } from "@checkin/quickbooks";
import type { FailureReport } from "@checkin/component-kit";
import { type CompletedReceipt, DEFAULT_CURRENCY } from "@checkin/receipt-types";
import { describeDb } from "../helpers/db";
import { db, getPrisma } from "../../db";
import { configureBulkDonation } from "../../runtime";
import { ingestInKind, recordInKindDonor } from "../../inKind";
import { inKindAcceptService } from "../../services/inKindAcceptService";
import { inKindKey, inKindPostingOnAt, inKindWaitingToPost, runInKindQbPosting } from "../../lib/in-kind-poster";
import { resolveInKindQb } from "../../lib/in-kind-resolve";
import { InKindQbResolveInputSchema, type InKindDecisionInput, type InKindQbResolveInput } from "../../lib/in-kind-schemas";
import { DEFAULT_DONATION_SETTINGS, readDonationSettings, updateDonationSettings } from "../../services/settingsService";
import type { InKindAccounts, InKindCapital, OwnerInfo } from "../../contract";
import { TEST_ORG_ID } from "../helpers/factories";
import { retryStuckItem, stuckItems } from "../../stuckItems";
import { z } from "zod";

/** Finance's capital decision on a gift's lines, as its two review steps leave it. */
async function decideCapital(giftId: number, capitalLineIds: number[], registeredAt: Date | null = new Date()) {
  await db.inKindDonation.update({ where: { id: giftId }, data: { capitalReviewNeeded: true } });
  await db.inKindDonationLine.updateMany({ where: { donationId: giftId }, data: { isCapital: false } });
  await db.inKindDonationLine.updateMany({ where: { id: { in: capitalLineIds } }, data: { isCapital: true, depreciationYears: 5, capitalBucketId: 1, registeredAt } });
}

const orgId = TEST_ORG_ID;
const FINANCE = 10;
const UPLOADER = 7;
const ACCOUNTS: Partial<Record<BooksMapRole, string>> = { INKIND_INCOME: "400", INKIND_CLEARING: "290", BENEVITY_BANK: "35" };
/** QuickBooks' chart of accounts: supplies and equipment for donated goods, plus a second expense account finance may pick. */
const QB_ACCOUNTS: QboAccount[] = [
  { Id: "400", Name: "In-kind income", FullyQualifiedName: "In-kind income", AccountType: "Other Income", Active: true },
  { Id: "600", Name: "Supplies", FullyQualifiedName: "Supplies", AccountType: "Expense", Active: true },
  { Id: "610", Name: "Materials", FullyQualifiedName: "Materials", AccountType: "Cost of Goods Sold", Active: true },
  { Id: "150", Name: "Equipment", FullyQualifiedName: "Equipment", AccountType: "Fixed Asset", Active: true },
  { Id: "290", Name: "In-kind clearing", FullyQualifiedName: "In-kind clearing", AccountType: "Other Current Liability", Active: true },
];
const PAPER_GTIN = "0012345678905";
const LATHE_GTIN = "0011111111116";
const BUCKETS: OwnerInfo[] = [
  { id: 1, name: "Robotics", archivedAt: null, quickBooksClassId: "C1" },
  { id: 2, name: "Shop", archivedAt: null, quickBooksClassId: "C2" },
];
const ACTOR = { actorUserId: FINANCE, actorUsername: "finance", correlationId: null };
const ACCEPT: InKindDecisionInput = { outcome: "accept", bucketId: 1, confirmOutsideDonorHousehold: true, confirmGoodsReceived: true };

interface PostedJournal {
  TxnDate: string;
  Line: { Amount: number; JournalEntryLineDetail: { PostingType: string; AccountRef: { value: string }; ClassRef?: { value: string } }; Description?: string }[];
  PrivateNote: string;
}

/** Dated and created-since reads of JournalEntry, Deposit and Purchase, Preferences, and JournalEntry creates. */
class FakeQbo {
  journals: QboJournalEntry[] = [];
  deposits: QboDeposit[] = [];
  purchases: QboPurchase[] = [];
  posts: { key: string; body: PostedJournal }[] = [];
  closeDate: string | null = null;
  /** The books closing date read fails. */
  refuseCloseRead = false;
  dropAfterCreate = false;
  /** The create fails without reaching the books. */
  refuseCreate = false;
  /** QuickBooks answers the nth create (from 0) with this status and fault codes. */
  createAnswer: ((n: number) => { status: number; codes?: string[] } | null) | null = null;
  private creates = 0;
  /** QuickBooks is down: every request but the closing-date read answers 503. */
  outage = false;
  /** QuickBooks answers the dated Deposit read, which every gift's post makes, with this status. */
  depositReadStatus: number | null = null;
  /** QuickBooks answers the created-since read with this status. */
  sinceReadStatus: number | null = null;
  createTimes = new Map<string, Date>();
  /** Runs inside a by-id read, standing in for a drain post that lands meanwhile. */
  duringByIdRead: (() => Promise<void>) | null = null;
  /** Runs after a created-since read has its answer, so what lands meanwhile is not in it. */
  afterSinceRead: (() => Promise<void>) | null = null;
  /** Runs after a dated JournalEntry read has its answer, while the post is between its claim and its settle. */
  afterJournalRead: (() => Promise<void>) | null = null;
  /** Runs after a create lands and before its answer, while the post is between its claim and its settle. */
  afterCreate: (() => Promise<void>) | null = null;
  private nextId = 9000;

  handle = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { intuit_tid: "tid", ...(status === 429 && { "Retry-After": "0" }) } });
    if (this.outage && !(url.searchParams.get("query") ?? "").startsWith("SELECT * FROM Preferences")) return json({ Fault: { Error: [] } }, 503);
    if ((init?.method ?? "GET") === "GET") {
      const query = url.searchParams.get("query") ?? "";
      if (query.startsWith("SELECT * FROM Account STARTPOSITION")) return json({ QueryResponse: { Account: QB_ACCOUNTS } });
      if (query === "SELECT * FROM Preferences" && this.refuseCloseRead) throw new Error("connection refused");
      if (query === "SELECT * FROM Preferences") return json({ QueryResponse: { Preferences: [{ AccountingInfoPrefs: this.closeDate ? { BookCloseDate: this.closeDate } : {} }] } });
      const since = /FROM JournalEntry WHERE MetaData\.CreateTime >= '([^']+)'/.exec(query);
      if (since) {
        if (this.sinceReadStatus) return json({ Fault: { Error: [] } }, this.sinceReadStatus);
        const list = this.journals.filter((j) => (this.createTimes.get(j.Id)?.getTime() ?? 0) >= Date.parse(since[1]));
        await this.afterSinceRead?.();
        return json({ QueryResponse: list.length ? { JournalEntry: list } : {} });
      }
      const m = /FROM (JournalEntry|Deposit|Purchase) WHERE TxnDate >= '([\d-]+)' AND TxnDate <= '([\d-]+)'/.exec(query);
      const byId = /FROM (JournalEntry|Deposit|Purchase) WHERE Id IN \(([^)]+)\)/.exec(query);
      if (byId) {
        await this.duringByIdRead?.();
        const all: { Id: string }[] = byId[1] === "JournalEntry" ? this.journals : byId[1] === "Deposit" ? this.deposits : this.purchases;
        const ids = byId[2].split(", ").map((quoted) => quoted.slice(1, -1));
        const list = all.filter((e) => ids.includes(e.Id));
        return json({ QueryResponse: list.length ? { [byId[1]]: list } : {} });
      }
      if (!m) throw new Error(`unexpected query ${query}`);
      if (m[1] === "Deposit" && this.depositReadStatus) return json({ Fault: { Error: [{ code: "4000" }] } }, this.depositReadStatus);
      const all: { TxnDate: string }[] = m[1] === "JournalEntry" ? this.journals : m[1] === "Deposit" ? this.deposits : this.purchases;
      const list = all.filter((e) => e.TxnDate >= m[2] && e.TxnDate <= m[3]);
      if (m[1] === "JournalEntry") await this.afterJournalRead?.();
      return json({ QueryResponse: list.length ? { [m[1]]: list } : {} });
    }
    if (!url.pathname.endsWith("/journalentry")) throw new Error(`unexpected write ${url.pathname}`);
    if (this.refuseCreate) throw new Error("connection refused");
    const answer = this.createAnswer?.(this.creates++);
    if (answer) return json({ Fault: { Error: (answer.codes ?? []).map((code) => ({ code })) } }, answer.status);
    const body = JSON.parse(String(init?.body)) as PostedJournal;
    this.posts.push({ key: url.searchParams.get("requestid") ?? "", body });
    const Id = String(this.nextId++);
    const TotalAmt = body.Line.filter((l) => l.JournalEntryLineDetail.PostingType === "Debit").reduce((s, l) => s + Math.round(l.Amount * 100), 0) / 100;
    this.journals.push({ Id, TxnDate: body.TxnDate, TotalAmt, PrivateNote: body.PrivateNote });
    this.createTimes.set(Id, new Date());
    await this.afterCreate?.();
    if (this.dropAfterCreate) throw new Error("socket hang up");
    return json({ JournalEntry: { Id } });
  };
}

let qbo: FakeQbo;
let accounts: Partial<Record<BooksMapRole, string>>;
/** What the register was asked to mint, by gift line. */
let registered: number[];
/** The expense account rules: supplies for any part, equipment for an asset; a GTIN here has no rule. */
let unruled: Set<string>;
let alerts: number;
/** The expense account rules port throws this, standing in for a fault in the app's own code. */
let rulesThrow: Error | null;
let failures: FailureReport[];

const fakeClient = () => new QuickBooksClient({ current: async () => "tok" }, { env: "sandbox", realmId: "123" }, new Pacer({ perSecond: 1e6, maxInFlight: 1e6 }));

/** Binds the library to the in-memory company; pass null for QuickBooks not connected. */
function configure(client: QuickBooksClient | null = fakeClient()) {
  const notCalled = async (): Promise<never> => {
    throw new Error("the drain reads capital from the gift's lines");
  };
  const capital: InKindCapital = {
    reviewNeeded: async () => false,
    review: { designationInput: z.never(), periodInput: z.never(), designate: notCalled, setPeriod: notCalled },
    register: async (_org, line) => {
      registered.push(line.giftLineId);
      return [`ITFA${line.giftLineId}`];
    },
  };
  const rules: InKindAccounts = {
    resolve: async (_org, parts) => {
      if (rulesThrow) throw rulesThrow;
      return parts.map((p) => (unruled.has(p.gtin13) ? { lineId: p.lineId, reason: "No account rule covers this part" } : { lineId: p.lineId, accountId: p.isCapital ? "150" : "600" }));
    },
  };
  configureBulkDonation({
    auth: { getPrincipal: async () => ({ id: FINANCE, name: "finance" }) },
    org: async () => ({ id: orgId, name: "Test Org" }),
    onFailure: (r) => void failures.push(r),
    owners: { list: async () => BUCKETS },
    inKind: {
      financeHolders: async () => [FINANCE],
      boardMembers: async () => [],
      householdsOf: async (ids) => new Map(ids.map((id) => [id, [id]])),
      householdsSharingSurname: async (checks) => checks.map(() => false),
      bucketsApprovedBy: async () => [],
      largeValueCents: async () => 50_000,
    },
    capital,
    orgDay: async (at) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(at),
    partAccounts: rules,
    quickBooksAccounts: async () => QB_ACCOUNTS.map((a) => ({ id: a.Id, name: a.FullyQualifiedName, accountType: a.AccountType ?? "", active: a.Active !== false })),
    inKindQb: {
      client: async () => client,
      booksMap: { accounts: async () => accounts, classes: async () => new Map([[1, "77"], [2, "78"]]) },
      sweepIncomplete: async () => void alerts++,
    },
  });
}

let receiptSeq = 0;
/** An accepted receipt gift: lines of 10.00 and 20.00 on a receipt totalling 33.00 with tax, and with `freeValueCents` a third line priced at $0 that finance values. */
async function acceptedGift(opts: { totalCents?: number; date?: string; freeValueCents?: number } = {}): Promise<number> {
  const receiptId = `33333333-3333-4333-8333-${String(++receiptSeq).padStart(12, "0")}`;
  const receipt: CompletedReceipt = {
    receiptId,
    orgId,
    submitterId: UPLOADER,
    vendorName: "Hardware Co",
    receiptNumber: null,
    orderNumber: null,
    currency: DEFAULT_CURRENCY,
    taxCents: 300,
    shippingCents: 0,
    tipCents: 0, feeCents: 0,
    discountCents: 0,
    receiptTotalCents: opts.totalCents ?? 3300,
    receiptDate: opts.date ?? "2026-10-20",
    needsReimbursement: false,
    reimbursementFor: null,
    submittedAt: "2026-10-20T12:00:00.000Z",
    backfill: false,
    isInKind: true,
    lineItems: [
      { receiptLineItemId: 1, lineNumber: 1, description: "Paper", gtin13: PAPER_GTIN, partNumber: null, manufacturer: null, quantity: 1, unitPriceCents: 1000, totalPriceCents: 1000, isDelayed: false },
      { receiptLineItemId: 2, lineNumber: 2, description: "Lathe", gtin13: LATHE_GTIN, partNumber: null, manufacturer: null, quantity: 1, unitPriceCents: 2000, totalPriceCents: 2000, isDelayed: false },
      ...(opts.freeValueCents === undefined
        ? []
        : [{ receiptLineItemId: 3, lineNumber: 3, description: "Free paper", gtin13: PAPER_GTIN, partNumber: null, manufacturer: null, quantity: 1, unitPriceCents: 0, totalPriceCents: 0, isDelayed: false }]),
    ],
  };
  await ingestInKind(receipt);
  await recordInKindDonor(orgId, receiptId, { firstName: "Jane", lastName: "Doe", companyName: null, email: "donor@example.org", noEmail: false }, 0);
  const { id } = await db.inKindDonation.findUniqueOrThrow({ where: { orgId_receiptId: { orgId, receiptId } } });
  const free = await db.inKindDonationLine.findMany({ where: { donationId: id, valueCents: 0 } });
  const lineValues = opts.freeValueCents === undefined ? undefined : free.map((l) => ({ lineId: l.id, valueCents: opts.freeValueCents as number }));
  await inKindAcceptService.decide("receipt", id, { ...ACCEPT, lineValues }, { actorUserId: FINANCE, actorUsername: "finance" });
  return id;
}

/** An accepted gift without a receipt with lines at `values`, a $0 among them as accepting never leaves one: written straight to the database. */
async function zeroLineManualGift(values = [3000, 0]): Promise<number> {
  const now = new Date();
  const { id } = await db.manualInKindDonation.create({
    data: {
      orgId,
      donorFirstName: "Sam",
      donorLastName: "Giver",
      donationDate: "2026-10-20",
      recordedByUserId: UPLOADER,
      decisionOutcome: "ACCEPTED",
      decidedByUserId: FINANCE,
      decidedAt: now,
      donorHouseholdAttestedAt: now,
      budgetOwnerId: 1,
      bucketAssignedByUserId: FINANCE,
      bucketAssignedAt: now,
      lines: { create: values.map((valueCents) => ({ gtin13: "0011111111116", quantity: 1, valueCents })) },
    },
  });
  return id;
}

const lineIds = async (id: number) => (await db.inKindDonationLine.findMany({ where: { donationId: id }, orderBy: { lineNumber: "asc" } })).map((l) => l.id);
const posting = (id: number) => db.inKindPosting.findUniqueOrThrow({ where: { orgId_source_giftId: { orgId, source: "receipt", giftId: id } } });
const bookings = (id: number) => db.inKindBooking.findMany({ where: { orgId, giftId: id }, orderBy: { side: "asc" } });
/** A receipt gift whose one automatic retry is spent, so the drain's next transient failure leaves it stuck for finance. */
const retrySpent = (id: number) => db.inKindPosting.create({ data: { orgId, source: "receipt", giftId: id, matchState: "POST_FAILED", qbTransientFailures: 1 } });
/** Switches the lane on with no gift waiting, so gifts recorded afterwards book on their own. */
const switchOn = async () => expect(await runInKindQbPosting(orgId, new Date(Date.now() - 60_000))).toMatchObject({ posted: 0 });

beforeEach(async () => {
  await db.workflowEvent.deleteMany({});
  await db.inKindDonation.deleteMany({});
  await db.manualInKindDonation.deleteMany({});
  await db.inKindSyncMark.deleteMany({});
  await db.inKindBooking.deleteMany({});
  await db.inKindPosting.deleteMany({});
  await db.donationOrgSettings.deleteMany({});
  qbo = new FakeQbo();
  // Finance's closing date; without one, nothing dated before today's switch-on could book.
  qbo.closeDate = "2026-06-30";
  globalThis.fetch = qbo.handle as typeof fetch;
  accounts = { ...ACCOUNTS };
  registered = [];
  unruled = new Set();
  alerts = 0;
  failures = [];
  rulesThrow = null;
  configure();
});

describeDb("in-kind drain", () => {
  it("does nothing, and stays switched off, until every in-kind role is in the books map", async () => {
    delete accounts.INKIND_INCOME;
    await expect(runInKindQbPosting(orgId)).resolves.toEqual({ unconfigured: true, waiting: 0 });
    accounts = { ...ACCOUNTS, INKIND_CLEARING: "35" };
    await expect(runInKindQbPosting(orgId)).resolves.toEqual({ unconfigured: true, waiting: 0 });
    expect(await inKindPostingOnAt(orgId)).toBeNull();
  });

  it("counts the gifts waiting while an in-kind role is missing", async () => {
    await acceptedGift();
    delete accounts.INKIND_INCOME;

    await expect(runInKindQbPosting(orgId)).resolves.toEqual({ unconfigured: true, waiting: 1 });
  });

  it("books a gift recorded after switch-on as one balanced journal entry, each line on its part's rule account", async () => {
    await switchOn();
    const id = await acceptedGift();
    const [, lathe] = await lineIds(id);
    await decideCapital(id, [lathe]);

    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ posted: 1 });

    expect(qbo.posts).toHaveLength(1);
    const { body, key } = qbo.posts[0];
    expect(key).toBe(inKindKey("receipt", id));
    expect(appKeyOf(body)).toBe(key);
    expect(body.TxnDate).toBe("2026-10-20");
    expect(body.Line.map((l) => [l.JournalEntryLineDetail.PostingType, l.JournalEntryLineDetail.AccountRef.value, l.Amount, l.JournalEntryLineDetail.ClassRef?.value])).toEqual([
      ["Credit", "400", 33, "77"],
      ["Debit", "600", 11, "77"],
      ["Debit", "150", 22, "77"],
    ]);
    expect(JSON.stringify(body)).not.toMatch(/Jane|Doe/);
    expect(await posting(id)).toMatchObject({ matchState: "CREATED", bookedTotalCents: 3300, bookedTxnDate: "2026-10-20", claimedAt: null });
    expect(await bookings(id)).toMatchObject([{ side: "journal", qbEntity: "JournalEntry", qbTxnId: "9000", matchState: "CREATED" }]);
    const [item] = await inKindAcceptService.listQueue(orgId, FINANCE);
    expect(item).toBeUndefined();

    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ posted: 0 });
    expect(qbo.posts).toHaveLength(1);
  });

  it("never books a gift while a line waits on capital review", async () => {
    await switchOn();
    const id = await acceptedGift();
    await db.inKindDonation.update({ where: { id }, data: { capitalReviewNeeded: true } });
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ posted: 0 });
    expect(qbo.posts).toHaveLength(0);
    expect(await db.inKindPosting.count()).toBe(0);
  });

  it("registers a capital line before its gift books, in the same run, and never again", async () => {
    await switchOn();
    const id = await acceptedGift();
    const [, lathe] = await lineIds(id);
    await decideCapital(id, [lathe], null);

    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ posted: 1, capital: { registered: 1, failed: 0 } });
    expect(registered).toEqual([lathe]);
    expect(qbo.posts[0].body.Line.map((l) => l.JournalEntryLineDetail.AccountRef.value)).toEqual(["400", "600", "150"]);
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ capital: { registered: 0, failed: 0 } });
    expect(registered).toEqual([lathe]);
  });

  it("a $0 line that reaches the drain is a bug: the post fails for finance, never booked", async () => {
    await switchOn();
    const id = await zeroLineManualGift();
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ posted: 0, failed: 1 });
    expect(qbo.posts).toHaveLength(0);
    const held = await db.inKindPosting.findUniqueOrThrow({ where: { orgId_source_giftId: { orgId, source: "manual", giftId: id } } });
    expect(held).toMatchObject({ matchState: "NEEDS_FINANCE", qbLastError: expect.stringContaining("has no value to book") });
  });

  it("a receipt line priced at $0 books at finance's value; the receipt's tax stays on its priced lines and the entry balances", async () => {
    await switchOn();
    await acceptedGift({ freeValueCents: 500 });
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ posted: 1 });
    const [{ body }] = qbo.posts;
    const amounts = (type: string) => body.Line.filter((l) => l.JournalEntryLineDetail.PostingType === type).map((l) => [l.Description, Math.round(l.Amount * 100)]);
    expect(amounts("Credit")).toEqual([["In-kind contribution", 3800]]);
    expect(amounts("Debit")).toEqual([["Paper", 1100], ["Lathe", 2200], ["Free paper", 500]]);
  });

  it("before switch-on it only matches: a gift it cannot match waits for finance, unbooked", async () => {
    const id = await acceptedGift();
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ unbooked: 1 });
    expect(qbo.posts).toHaveLength(0);
    expect(await posting(id)).toMatchObject({ matchState: "UNBOOKED", qbCreateAttemptedAt: null });
  });

  it("matches finance's clearing-account pair and claims both entries", async () => {
    const id = await acceptedGift();
    qbo.deposits.push({ Id: "51", TxnDate: "2026-10-21", TotalAmt: 33, DepositToAccountRef: { value: "290" } });
    qbo.purchases.push({ Id: "52", TxnDate: "2026-10-21", TotalAmt: 33, AccountRef: { value: "290" } });
    qbo.deposits.push({ Id: "53", TxnDate: "2026-10-21", TotalAmt: 33, DepositToAccountRef: { value: "35" } });

    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ matched: 1 });

    expect(qbo.posts).toHaveLength(0);
    expect(await bookings(id)).toMatchObject([
      { side: "expense", qbEntity: "Purchase", qbTxnId: "52", matchState: "MATCHED" },
      { side: "revenue", qbEntity: "Deposit", qbTxnId: "51", matchState: "MATCHED" },
    ]);
    expect(await posting(id)).toMatchObject({ matchState: "MATCHED", bookedTotalCents: 3300 });
  });

  it("two gifts of the same value and date are finance's to match, never first-come", async () => {
    const a = await acceptedGift();
    const b = await acceptedGift();
    qbo.deposits.push({ Id: "51", TxnDate: "2026-10-20", TotalAmt: 33, DepositToAccountRef: { value: "290" } });
    qbo.purchases.push({ Id: "52", TxnDate: "2026-10-20", TotalAmt: 33, AccountRef: { value: "290" } });

    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ needs_finance: 2 });
    expect(await db.inKindBooking.count()).toBe(0);
    for (const id of [a, b]) expect((await posting(id)).qbNote).toMatch(/another of the same value/);
  });

  it("a half pair goes to finance and is never booked as a whole entry", async () => {
    await switchOn();
    const id = await acceptedGift();
    qbo.deposits.push({ Id: "51", TxnDate: "2026-10-20", TotalAmt: 33, DepositToAccountRef: { value: "290" } });
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ needs_finance: 1 });
    expect(qbo.posts).toHaveLength(0);
    expect((await posting(id)).qbNote).toMatch(/Deposit 51/);
  });

  it("with no closing date, an evening switch-on books a gift dated that same org day, and none dated the day before", async () => {
    qbo.closeDate = null;
    // 20:00 on 1 June in Chicago, already 2 June in UTC.
    await runInKindQbPosting(orgId, new Date("2026-06-02T01:00:00Z"));
    const sameDay = await acceptedGift({ date: "2026-06-01" });
    const dayBefore = await acceptedGift({ date: "2026-05-31", totalCents: 4300 });

    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ posted: 1, unbooked: 1 });
    expect(qbo.posts.map((p) => p.body.TxnDate)).toEqual(["2026-06-01"]);
    expect((await posting(sameDay)).matchState).toBe("CREATED");
    expect((await posting(dayBefore)).matchState).toBe("UNBOOKED");

    // The drain leaves a refused gift for finance.
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ posted: 0, unbooked: 0 });
    expect(qbo.posts).toHaveLength(1);
  });

  it("nothing dated on or before the books closing date is booked", async () => {
    await switchOn();
    qbo.closeDate = "2026-10-31";
    const id = await acceptedGift();
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ unbooked: 1 });
    expect(qbo.posts).toHaveLength(0);
    expect((await posting(id)).qbNote).toMatch(/closed books/);
  });

  it("a failed post leaves the gift stuck with finance, the run goes on, and the drain never retries it", async () => {
    await switchOn();
    const gifts = [await acceptedGift(), await acceptedGift()];
    rulesThrow = new Error("rules exploded");

    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ failed: 2 });
    for (const id of gifts) {
      expect(await posting(id)).toMatchObject({ matchState: "NEEDS_FINANCE", qbFirstFailedAt: expect.any(Date), qbLastError: expect.stringMatching(/rules exploded/), qbNote: expect.stringMatching(/rules exploded/) });
    }
    expect((await inKindAcceptService.listQueue(orgId, FINANCE)).filter((g) => g.qbState === "NEEDS_FINANCE").map((g) => g.id).sort()).toEqual([...gifts].sort());

    rulesThrow = null;
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ posted: 0, failed: 0, waiting: 2 });
    expect(qbo.posts).toHaveLength(0);
  });

  it("a retry from the Problems list posts a stuck gift once and clears its failure", async () => {
    await switchOn();
    const id = await acceptedGift();
    rulesThrow = new Error("rules exploded");
    await runInKindQbPosting(orgId);
    rulesThrow = null;

    await retryStuckItem({ id: `receipt ${id}`, step: "QuickBooks posting" });

    expect(await posting(id)).toMatchObject({ matchState: "CREATED", qbFirstFailedAt: null, qbLastError: null });
    expect(qbo.posts).toHaveLength(1);
    expect(await stuckItems()).toEqual([]);
    await expect(retryStuckItem({ id: `receipt ${id}`, step: "QuickBooks posting" })).rejects.toMatchObject({ status: 404 });
    expect(qbo.posts).toHaveLength(1);
  });

  it("a retry while the closing date cannot be read reports that nothing was posted and keeps the gift stuck", async () => {
    await switchOn();
    const id = await acceptedGift();
    rulesThrow = new Error("rules exploded");
    await runInKindQbPosting(orgId);
    rulesThrow = null;
    const { qbFirstFailedAt } = await posting(id);
    qbo.refuseCloseRead = true;

    await expect(retryStuckItem({ id: `receipt ${id}`, step: "QuickBooks posting" })).rejects.toMatchObject({ status: 409 });

    expect(await posting(id)).toMatchObject({ qbFirstFailedAt });
    expect(qbo.posts).toHaveLength(0);
    expect(await stuckItems()).toHaveLength(1);
    qbo.refuseCloseRead = false;
  });

  it("finance can book a stuck gift, which clears its failure", async () => {
    await switchOn();
    const id = await acceptedGift();
    rulesThrow = new Error("rules exploded");
    await runInKindQbPosting(orgId);
    expect((await posting(id)).matchState).toBe("NEEDS_FINANCE");

    rulesThrow = null;
    expect(await resolve(id, { action: "book" })).toMatchObject({ qbState: "CREATED" });
    expect(await posting(id)).toMatchObject({ qbFirstFailedAt: null, qbLastError: null });
  });

  it("finance's failed book keeps the gift stuck from its first failure, and can always be asked again", async () => {
    await switchOn();
    const id = await acceptedGift();
    rulesThrow = new Error("rules exploded");
    await runInKindQbPosting(orgId);
    const { qbFirstFailedAt } = await posting(id);

    for (let retry = 0; retry < 2; retry++) {
      await expect(resolve(id, { action: "book" })).rejects.toMatchObject({ status: 503, message: "QuickBooks failed while booking; the gift can be booked again" });
      expect(await posting(id)).toMatchObject({ matchState: "NEEDS_FINANCE", qbFirstFailedAt });
    }

    rulesThrow = null;
    expect(await resolve(id, { action: "book" })).toMatchObject({ qbState: "CREATED" });
  });

  it("a run that cannot read the closing date leaves the gift waiting, not stuck, and the next run posts it", async () => {
    await switchOn();
    const id = await acceptedGift();
    qbo.refuseCloseRead = true;
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ waiting: 1, failed: 0, closeDateRead: false });
    expect(failures).toEqual([expect.objectContaining({ lane: "in-kind-posting", detail: "books closing date" })]);
    expect(await posting(id)).toMatchObject({ matchState: "POST_FAILED", qbFirstFailedAt: null });
    expect(await stuckItems()).toEqual([]);

    qbo.refuseCloseRead = false;
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ posted: 1 });
  });

  it("a create that landed but went unanswered is found by its key on the next run's retry, never booked twice", async () => {
    await switchOn();
    const id = await acceptedGift();
    qbo.dropAfterCreate = true;
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ waiting: 1, failed: 0 });
    expect(await posting(id)).toMatchObject({ matchState: "POST_FAILED", qbCreateAttemptedAt: expect.any(Date), qbFirstFailedAt: null, qbTransientFailures: 1 });
    expect(await stuckItems()).toEqual([]);

    await expect(inKindAcceptService.decide("receipt", id, { ...ACCEPT, bucketId: 2 }, { actorUserId: FINANCE, actorUsername: "finance" })).rejects.toMatchObject({ status: 409 });

    qbo.dropAfterCreate = false;
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ posted: 1 });
    expect(qbo.posts).toHaveLength(1);
    expect(await bookings(id)).toMatchObject([{ side: "journal", qbTxnId: "9000" }]);
    expect(await posting(id)).toMatchObject({ matchState: "CREATED", qbTransientFailures: 0 });
    expect(failures).toEqual([]);
  });

  it("a settle that throws after the create leaves the gift stuck with its error, the run carries on, and a retry links the entry without a second create", async () => {
    await switchOn();
    const stuck = await acceptedGift();
    // Another value: an unclaimed entry of the same value and date would send this gift to finance.
    const next = await acceptedGift({ totalCents: 4400 });
    const transaction = vi.spyOn(getPrisma(), "$transaction");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    qbo.afterCreate = async () => {
      qbo.afterCreate = null;
      transaction.mockRejectedValueOnce(new Error("deadlock detected"));
    };

    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ failed: 1, posted: 1 });
    transaction.mockRestore();
    expect(await posting(stuck)).toMatchObject({ matchState: "NEEDS_FINANCE", claimedAt: null, qbCreateAttemptedAt: expect.any(Date), qbFirstFailedAt: expect.any(Date), qbLastError: expect.stringMatching(/deadlock detected/) });
    expect(await bookings(stuck)).toEqual([]);
    expect(await posting(next)).toMatchObject({ matchState: "CREATED" });
    expect(await stuckItems()).toEqual([expect.objectContaining({ id: `receipt ${stuck}`, step: "QuickBooks posting" })]);
    expect(failures).toEqual([expect.objectContaining({ lane: "in-kind-posting", detail: `receipt gift ${stuck}` })]);

    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ waiting: 1, posted: 0 });
    expect(qbo.posts).toHaveLength(2);

    await retryStuckItem({ id: `receipt ${stuck}`, step: "QuickBooks posting" });
    expect(qbo.posts).toHaveLength(2);
    expect(await bookings(stuck)).toMatchObject([{ side: "journal", qbTxnId: "9000" }]);
    expect(await stuckItems()).toEqual([]);
  });

  it("a settle that throws a throttle releases the claim unfailed; the run's one retry links the entry and goes on to the next gift", async () => {
    await switchOn();
    const throttled = await acceptedGift();
    const next = await acceptedGift({ totalCents: 4400 });
    const transaction = vi.spyOn(getPrisma(), "$transaction");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    qbo.afterCreate = async () => {
      qbo.afterCreate = null;
      transaction.mockRejectedValueOnce(new QboThrottledError("QBO create failed 429", "tid", new Date()));
    };

    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ throttled: 1, posted: 2, failed: 0 });
    transaction.mockRestore();
    expect(await posting(throttled)).toMatchObject({ matchState: "CREATED", qbFirstFailedAt: null, qbLastError: null });
    expect(await bookings(throttled)).toMatchObject([{ side: "journal", qbTxnId: "9000" }]);
    expect(await posting(next)).toMatchObject({ matchState: "CREATED" });
    expect(qbo.posts).toHaveLength(2);
    expect(failures).toEqual([]);
    expect(await stuckItems()).toEqual([]);
  });

  it("claims that throw are counted failed and the run goes on to every gift", async () => {
    await switchOn();
    for (let i = 0; i < 4; i++) await acceptedGift();
    const transaction = vi.spyOn(getPrisma(), "$transaction").mockRejectedValue(new Error("connection dropped"));
    vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ failed: 4 });
    transaction.mockRestore();
    expect(qbo.posts).toHaveLength(0);
  });

  describe("any failed post leaves the gift stuck, whatever its kind", () => {
    it("QuickBooks down on two runs: every gift the runs reach is stuck, and Retry clears each", async () => {
      await switchOn();
      const gifts = [await acceptedGift(), await acceptedGift(), await acceptedGift(), await acceptedGift({ totalCents: 4400 })];
      qbo.outage = true;
      vi.spyOn(console, "warn").mockImplementation(() => {});

      await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ waiting: 4, failed: 0 });
      await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ failed: 4 });
      for (const id of gifts) expect(await posting(id)).toMatchObject({ matchState: "NEEDS_FINANCE", qbFirstFailedAt: expect.any(Date) });

      qbo.outage = false;
      await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ posted: 0, waiting: 4 });
      for (const item of await stuckItems()) await retryStuckItem(item);
      for (const id of gifts) expect(await posting(id)).toMatchObject({ qbFirstFailedAt: null });
      expect(qbo.posts.length).toBeGreaterThan(0);
    });

    it("hands each saved failure to the on-failure port with its kind", async () => {
      await switchOn();
      const id = await acceptedGift();
      qbo.createAnswer = () => ({ status: 500 });
      vi.spyOn(console, "warn").mockImplementation(() => {});

      await runInKindQbPosting(orgId);
      expect(failures).toEqual([]);
      await runInKindQbPosting(orgId);

      expect(failures).toEqual([expect.objectContaining({ lane: "in-kind-posting", kind: "system", detail: `receipt gift ${id}` })]);
    });

    it("hands a post that throws to the on-failure port", async () => {
      await switchOn();
      const id = await acceptedGift();
      const transaction = vi.spyOn(getPrisma(), "$transaction").mockRejectedValue(new Error("connection dropped"));
      vi.spyOn(console, "warn").mockImplementation(() => {});

      await runInKindQbPosting(orgId);
      transaction.mockRestore();

      expect(failures).toEqual([{ lane: "in-kind-posting", kind: "bug", detail: `receipt gift ${id}` }]);
    });

    it("a lost connection leaves the gift stuck and the run tries the rest", async () => {
      await switchOn();
      const gifts = [await acceptedGift(), await acceptedGift(), await acceptedGift()];
      qbo.createAnswer = () => ({ status: 401 });

      await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ failed: 3 });
      for (const id of gifts) expect(await posting(id)).toMatchObject({ matchState: "NEEDS_FINANCE", qbFirstFailedAt: expect.any(Date) });
      expect(qbo.posts).toHaveLength(0);
    });

    it("a refusal names the fault code and request id, and refusals with one code never stop the run", async () => {
      await switchOn();
      const refused = [await acceptedGift(), await acceptedGift(), await acceptedGift()];
      const next = await acceptedGift({ totalCents: 4400 });
      qbo.createAnswer = (n) => (n < 3 ? { status: 400, codes: ["6000"] } : null);

      await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ failed: 3, posted: 1 });
      for (const id of refused) {
        expect(await posting(id)).toMatchObject({ matchState: "NEEDS_FINANCE", qbLastError: expect.stringMatching(/QuickBooks refused this gift: .*intuit_tid=tid.*codes 6000/) });
      }
      expect(await posting(next)).toMatchObject({ matchState: "CREATED" });
      await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ posted: 0 });
      expect(qbo.posts).toHaveLength(1);
    });

    it("a failed read for the gift's own earlier entry keeps it stuck; nothing is created until a retry finds the entry", async () => {
      await switchOn();
      const id = await acceptedGift();
      await retrySpent(id);
      qbo.dropAfterCreate = true;
      await runInKindQbPosting(orgId);
      const { qbFirstFailedAt } = await posting(id);
      qbo.dropAfterCreate = false;
      qbo.sinceReadStatus = 503;

      await expect(retryStuckItem({ id: `receipt ${id}`, step: "QuickBooks posting" })).rejects.toMatchObject({ status: 503 });
      expect(await posting(id)).toMatchObject({ matchState: "NEEDS_FINANCE", qbFirstFailedAt, qbLastError: expect.stringMatching(/may already have booked this gift/) });
      expect(qbo.posts).toHaveLength(1);
      await expect(resolve(id, { action: "skip", basis: "not_to_book", reason: "looks unbooked" })).rejects.toMatchObject({ status: 503 });

      qbo.sinceReadStatus = null;
      await retryStuckItem({ id: `receipt ${id}`, step: "QuickBooks posting" });
      expect(qbo.posts).toHaveLength(1);
      expect(await bookings(id)).toMatchObject([{ side: "journal", qbTxnId: "9000" }]);
    });

    it("a gift held without calling QuickBooks is not stuck", async () => {
      await switchOn();
      const noValue = await zeroLineManualGift([0]);

      await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ held: 1, failed: 0 });
      expect(await db.inKindPosting.findUniqueOrThrow({ where: { orgId_source_giftId: { orgId, source: "manual", giftId: noValue } } })).toMatchObject({ matchState: "NEEDS_FINANCE", qbFirstFailedAt: null });
    });
  });

  describe("a post that loses its claim", () => {
    const loseClaim = (id: number, claimedAt: Date) => db.inKindPosting.update({ where: { orgId_source_giftId: { orgId, source: "receipt", giftId: id } }, data: { claimedAt } });

    it("leaves no note when the post that took over linked the same entry", async () => {
      await switchOn();
      const id = await acceptedGift();
      qbo.afterCreate = async () => {
        qbo.afterCreate = null;
        await loseClaim(id, new Date(Date.now() - STALE_CLAIM_MS - 1000));
        await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ posted: 1 });
      };

      await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ posted: 0, waiting: 1 });

      expect(qbo.posts).toHaveLength(1);
      expect(await bookings(id)).toMatchObject([{ side: "journal", qbTxnId: "9000" }]);
      expect(await posting(id)).toMatchObject({ matchState: "CREATED", qbNote: null });
    });

    it("leaves no note for an entry it found rather than created", async () => {
      await switchOn();
      const id = await acceptedGift();
      qbo.journals.push({ Id: "9100", TxnDate: "2026-10-20", TotalAmt: 33, PrivateNote: `[checkin:${inKindKey("receipt", id)}]` });
      qbo.afterJournalRead = async () => {
        qbo.afterJournalRead = null;
        await loseClaim(id, new Date(0));
      };

      await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ waiting: 1 });

      expect(qbo.posts).toHaveLength(0);
      expect((await posting(id)).qbNote).toBeNull();
    });

    it("notes an entry it created that the gift does not hold", async () => {
      await switchOn();
      const id = await acceptedGift();
      qbo.afterCreate = async () => {
        await loseClaim(id, new Date(0));
      };

      await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ waiting: 1 });

      expect(await bookings(id)).toEqual([]);
      expect((await posting(id)).qbNote).toMatch(/JournalEntry 9000 was created by a post that lost its claim/);
    });
  });

  it("the daily sweep notes an app entry its gift does not hold", async () => {
    await switchOn();
    const id = await acceptedGift();
    await runInKindQbPosting(orgId);
    const key = inKindKey("receipt", id);
    qbo.journals.push({ Id: "9100", TxnDate: "2026-10-20", TotalAmt: 33, PrivateNote: `[checkin-test] [checkin:${key}]` });
    qbo.createTimes.set("9100", new Date());

    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ sweep: { flagged: 1 } });
    expect((await posting(id)).qbNote).toMatch(/JournalEntry 9100 carries this gift's key but is not linked/);
  });
});

describeDb("in-kind drain — a journal entry finance voided", () => {
  /** An attempted gift whose create landed but never settled: QuickBooks holds its keyed entry. */
  const landed = async () => {
    await switchOn();
    const id = await acceptedGift();
    await retrySpent(id);
    qbo.dropAfterCreate = true;
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ failed: 1 });
    qbo.dropAfterCreate = false;
    return { id, first: qbo.journals[0] };
  };
  /** QuickBooks keeps a voided entry's memo, at a zero total. */
  const voidEntry = (entry: QboJournalEntry) => void (entry.TotalAmt = 0);
  const secondKeyedEntry = (entry: QboJournalEntry) => {
    const copy = { ...entry, Id: "9100" };
    qbo.journals.push(copy);
    qbo.createTimes.set(copy.Id, new Date());
    return copy;
  };

  it("a retry books a replacement when the only keyed entry was voided, and the sweep raises nothing for the void", async () => {
    const { id, first } = await landed();
    voidEntry(first);

    await retryStuckItem({ id: `receipt ${id}`, step: "QuickBooks posting" });
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ sweep: { flagged: 0 } });

    expect(qbo.posts).toHaveLength(2);
    const replacement = qbo.journals[1];
    expect(replacement.Id).not.toBe(first.Id);
    expect(await bookings(id)).toMatchObject([{ side: "journal", qbTxnId: replacement.Id }]);
    expect(await posting(id)).toMatchObject({ matchState: "CREATED", qbNote: null });
  });

  it("a retry links the live entry when one of two keyed entries was voided", async () => {
    const { id, first } = await landed();
    const live = secondKeyedEntry(first);
    voidEntry(first);

    await retryStuckItem({ id: `receipt ${id}`, step: "QuickBooks posting" });

    expect(qbo.posts).toHaveLength(1);
    expect(await bookings(id)).toMatchObject([{ side: "journal", qbTxnId: live.Id }]);
  });

  it("on retry, two live keyed entries still go to finance", async () => {
    const { id, first } = await landed();
    secondKeyedEntry(first);

    await expect(retryStuckItem({ id: `receipt ${id}`, step: "QuickBooks posting" })).rejects.toMatchObject({ status: 409 });

    expect(qbo.posts).toHaveLength(1);
    expect(await posting(id)).toMatchObject({ matchState: "NEEDS_FINANCE", qbFirstFailedAt: null, qbNote: expect.stringMatching(/carry its key/) });
  });

  it("finance's skip applies when the gift's only keyed entry was voided", async () => {
    const { id, first } = await landed();
    voidEntry(first);

    expect(await resolveInKindQb(orgId, "receipt", id, { action: "skip", basis: "booked_by_hand", reason: "booked by hand" }, ACTOR)).toMatchObject({ qbState: "DISMISSED" });
    expect(await bookings(id)).toEqual([]);
  });
});

describeDb("finance skips a gift whose create may have landed", () => {
  const SKIP = { action: "skip", basis: "not_to_book", reason: "Given back to the donor" } as const;
  const CONFIRMED = { ...SKIP, checkedQuickBooks: true };
  const settled = async () => JSON.parse((await events("IN_KIND_QB_SETTLED")).at(-1)?.payload ?? "{}");
  const keyedEntry = (id: number, entryId: string) => {
    qbo.journals.push({ Id: entryId, TxnDate: "2026-10-20", TotalAmt: 33, PrivateNote: `[checkin-test] [checkin:${inKindKey("receipt", id)}]` });
    qbo.createTimes.set(entryId, new Date());
  };
  /** A gift stuck after its create went unanswered; `landed` says whether QuickBooks holds the entry. */
  async function attemptedGift(landed: boolean) {
    await switchOn();
    const id = await acceptedGift();
    await retrySpent(id);
    if (landed) qbo.dropAfterCreate = true;
    else qbo.refuseCreate = true;
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ failed: 1 });
    qbo.dropAfterCreate = qbo.refuseCreate = false;
    return id;
  }

  it.each([
    ["the read fails", 503, () => void (qbo.sinceReadStatus = 503), /check for the app's own entry failed/],
    ["QuickBooks throttles the read", 503, () => void (qbo.sinceReadStatus = 429), /asked the app to slow down/],
    ["QuickBooks is not connected", 503, () => configure(null), /not connected/],
    ["two entries carry the gift's key", 409, (id: number) => { keyedEntry(id, "9100"); keyedEntry(id, "9101"); }, /9100, 9101 carry its key/],
  ])("when %s, refuses until finance confirms they checked QuickBooks, then skips and records why the app couldn't tell", async (_name, status, arrange, why) => {
    const id = await attemptedGift(false);
    arrange(id);

    await expect(resolve(id, SKIP)).rejects.toMatchObject({ status, code: QUICKBOOKS_UNSURE });
    await expect(resolve(id, { ...SKIP, checkedQuickBooks: false })).rejects.toMatchObject({ status, code: QUICKBOOKS_UNSURE });
    expect((await posting(id)).matchState).toBe("NEEDS_FINANCE");

    expect(await resolve(id, CONFIRMED)).toMatchObject({ qbState: "DISMISSED" });
    expect(await settled()).toMatchObject({ to: "DISMISSED", basis: "not_to_book", reason: SKIP.reason, checkedQuickBooks: true, unsureWhy: expect.stringMatching(why) });
  });

  it("links the app's own entry when the look finds it, even with the confirmation", async () => {
    const id = await attemptedGift(true);
    expect(await resolve(id, CONFIRMED)).toMatchObject({ qbState: "CREATED" });
    expect(await bookings(id)).toMatchObject([{ side: "journal", qbTxnId: "9000" }]);
  });

  it("is refused while a post holds the gift's claim, even with the confirmation", async () => {
    const id = await attemptedGift(false);
    qbo.sinceReadStatus = 503;
    await db.inKindPosting.updateMany({ where: { orgId, giftId: id }, data: { matchState: "POSTING", claimedAt: new Date() } });
    await expect(resolve(id, CONFIRMED)).rejects.toMatchObject({ status: 409, code: undefined });
    expect((await posting(id)).matchState).toBe("POSTING");
  });

  it("never posts a skipped gift, and the daily sweep still flags an app entry that turns up after a confirmed skip", async () => {
    const id = await attemptedGift(false);
    qbo.sinceReadStatus = 503;
    await resolve(id, CONFIRMED);
    expect(await settled()).toMatchObject({ answeredEntries: [] });
    qbo.sinceReadStatus = null;
    keyedEntry(id, "9100");

    await expect(resolve(id, { action: "book" })).rejects.toMatchObject({ status: 409 });
    await expect(retryStuckItem({ id: `receipt ${id}`, step: "QuickBooks posting" })).rejects.toMatchObject({ status: 404 });
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ posted: 0, sweep: { flagged: 1 } });

    expect(qbo.posts).toHaveLength(0);
    expect(await posting(id)).toMatchObject({ matchState: "DISMISSED", qbNote: expect.stringMatching(/JournalEntry 9100 carries this gift's key but is not linked/) });
    expect(await inKindAcceptService.listQueue(orgId, FINANCE)).toMatchObject([{ id, qbState: "DISMISSED" }]);
  });
});

const resolve = (id: number, input: InKindQbResolveInput) => resolveInKindQb(orgId, "receipt", id, input, ACTOR);
const events = (type: string) => db.workflowEvent.findMany({ where: { orgId, eventType: type }, orderBy: { id: "asc" } });
/** Gifts recorded before the lane switched on, which the drain handed to finance: nothing in QuickBooks matched them. */
async function unbookedGifts(n: number): Promise<number[]> {
  const ids: number[] = [];
  for (let i = 0; i < n; i++) ids.push(await acceptedGift());
  await runInKindQbPosting(orgId);
  for (const id of ids) expect((await posting(id)).matchState).toBe("UNBOOKED");
  return ids;
}
const unbookedGift = async () => (await unbookedGifts(1))[0];
const handJournal = (id: string, lines: [string, string, number][], total = 33): QboJournalEntry => ({
  Id: id,
  TxnDate: "2026-10-20",
  TotalAmt: total,
  Line: lines.map(([type, account, amount]) => ({ Amount: amount, JournalEntryLineDetail: { PostingType: type as "Debit" | "Credit", AccountRef: { value: account } } })),
});

describeDb("finance's QuickBooks actions on an in-kind gift", () => {
  it("takes book, skip with a reason, or match by journal entry id or by a deposit and a purchase", () => {
    const ok = (v: unknown) => InKindQbResolveInputSchema.safeParse(v).success;
    expect(ok({ action: "book" })).toBe(true);
    expect(ok({ action: "skip", basis: "booked_by_hand", reason: "Booked by hand" })).toBe(true);
    expect(ok({ action: "skip", basis: "not_to_book", reason: "  " })).toBe(false);
    expect(ok({ action: "skip", basis: "not_to_book" })).toBe(false);
    expect(ok({ action: "skip", reason: "Booked by hand" })).toBe(false);
    expect(ok({ action: "skip", basis: "other", reason: "Booked by hand" })).toBe(false);
    expect(ok({ action: "match", journalEntryId: "88" })).toBe(true);
    expect(ok({ action: "match", depositId: "51", purchaseId: "52" })).toBe(true);
    expect(ok({ action: "match", depositId: "51" })).toBe(false);
    expect(ok({ action: "match", journalEntryId: "88", depositId: "51", purchaseId: "52" })).toBe(false);
    expect(ok({ action: "clear", reason: "Voided it" })).toBe(true);
    expect(ok({ action: "clear" })).toBe(false);
  });

  it("skip settles the gift with the reason audited, and it leaves the queue and the drain for good", async () => {
    const id = await unbookedGift();
    const row = await resolve(id, { action: "skip", basis: "booked_by_hand", reason: "Booked by hand in 2025" });
    expect(row).toMatchObject({ id, qbState: "DISMISSED", waitingOn: [] });
    expect(JSON.stringify(row)).not.toMatch(/Jane|Doe/);
    const [event] = await events("IN_KIND_QB_SETTLED").then((e) => e.filter((x) => x.actorUserId === FINANCE));
    expect(JSON.parse(event.payload ?? "{}")).toMatchObject({ from: "UNBOOKED", to: "DISMISSED", manual: true, basis: "booked_by_hand", reason: "Booked by hand in 2025" });
    expect(event.payload).not.toMatch(/checkedQuickBooks/);
    expect(await inKindAcceptService.listQueue(orgId, FINANCE)).toEqual([]);

    await switchOn();
    await runInKindQbPosting(orgId);
    expect(qbo.posts).toHaveLength(0);
    await expect(resolve(id, { action: "skip", basis: "not_to_book", reason: "again" })).rejects.toMatchObject({ status: 409 });
  });

  it("skip needs a reason and a gift the drain handed over", async () => {
    const id = await acceptedGift();
    await expect(resolve(id, { action: "skip", basis: "not_to_book", reason: " " })).rejects.toMatchObject({ status: 400 });
    await expect(resolve(id, { action: "skip", basis: "not_to_book", reason: "x" })).rejects.toMatchObject({ status: 409 });
    await expect(resolve(999_999, { action: "skip", basis: "not_to_book", reason: "x" })).rejects.toMatchObject({ status: 404 });
  });

  it("book creates the journal entry for a gift recorded before switch-on, audited as finance", async () => {
    const id = await unbookedGift();
    const row = await resolve(id, { action: "book" });
    expect(row).toMatchObject({ qbState: "CREATED", revenueBooking: "CREATED", expenseBooking: "CREATED" });
    expect(qbo.posts).toHaveLength(1);
    expect(await events("IN_KIND_QB_BOOK_REQUESTED")).toMatchObject([{ actorUserId: FINANCE }]);
    expect((await events("IN_KIND_QB_SETTLED")).at(-1)).toMatchObject({ actorUserId: FINANCE });
  });

  it("book is refused while a line waits on capital review", async () => {
    const id = await unbookedGift();
    await db.inKindDonation.update({ where: { id }, data: { capitalReviewNeeded: true } });
    await expect(resolve(id, { action: "book" })).rejects.toMatchObject({ status: 409 });
    expect(qbo.posts).toHaveLength(0);
    expect((await posting(id)).matchState).toBe("UNBOOKED");
  });

  it("book is refused in closed books; the gift can only be skipped", async () => {
    qbo.closeDate = "2026-10-31";
    const id = await unbookedGift();
    await expect(resolve(id, { action: "book" })).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/only be skipped/) });
    expect(qbo.posts).toHaveLength(0);
  });

  it("matches a hand-booked journal entry by id only when it is for the gift's value on in-kind accounts", async () => {
    const id = await unbookedGift();
    qbo.journals.push(handJournal("80", [["Credit", "400", 30], ["Debit", "600", 30]], 30));
    qbo.journals.push(handJournal("81", [["Credit", "400", 33], ["Debit", "35", 33]]));
    qbo.journals.push(handJournal("82", [["Credit", "400", 33], ["Debit", "600", 11], ["Debit", "150", 22]]));
    await expect(resolve(id, { action: "match", journalEntryId: "80" })).rejects.toMatchObject({ status: 422 });
    await expect(resolve(id, { action: "match", journalEntryId: "81" })).rejects.toMatchObject({ status: 422 });
    await expect(resolve(id, { action: "match", journalEntryId: "404" })).rejects.toMatchObject({ status: 422 });

    expect(await resolve(id, { action: "match", journalEntryId: "82" })).toMatchObject({ qbState: "MATCHED" });
    expect(await bookings(id)).toMatchObject([{ side: "journal", qbEntity: "JournalEntry", qbTxnId: "82", matchState: "MATCHED" }]);
    expect(JSON.parse((await events("IN_KIND_QB_SETTLED")).at(-1)?.payload ?? "{}")).toMatchObject({ manual: true, to: "MATCHED" });
  });

  it("a match claims the entries once: a second gift is refused by the unique index", async () => {
    const [a, b] = await unbookedGifts(2);
    qbo.deposits.push({ Id: "51", TxnDate: "2026-10-20", TotalAmt: 33, DepositToAccountRef: { value: "290" } });
    qbo.purchases.push({ Id: "52", TxnDate: "2026-10-20", TotalAmt: 33, AccountRef: { value: "290" } });

    expect(await resolve(a, { action: "match", depositId: "51", purchaseId: "52" })).toMatchObject({ qbState: "MATCHED" });
    await expect(resolve(b, { action: "match", depositId: "51", purchaseId: "52" })).rejects.toMatchObject({ status: 409 });
    expect(await bookings(b)).toEqual([]);
    expect((await posting(b)).matchState).toBe("UNBOOKED");
  });

  it("a pair match is refused off the clearing account", async () => {
    const id = await unbookedGift();
    qbo.deposits.push({ Id: "51", TxnDate: "2026-10-20", TotalAmt: 33, DepositToAccountRef: { value: "35" } });
    qbo.purchases.push({ Id: "52", TxnDate: "2026-10-20", TotalAmt: 33, AccountRef: { value: "290" } });
    await expect(resolve(id, { action: "match", depositId: "51", purchaseId: "52" })).rejects.toMatchObject({ status: 422 });
    expect(await bookings(id)).toEqual([]);
  });

  it("a match is refused when the drain attempts a create between the read and the write", async () => {
    const id = await unbookedGift();
    qbo.journals.push(handJournal("82", [["Credit", "400", 33], ["Debit", "600", 33]]));
    qbo.duringByIdRead = async () => {
      await db.inKindPosting.update({ where: { orgId_source_giftId: { orgId, source: "receipt", giftId: id } }, data: { qbCreateAttemptedAt: new Date() } });
    };
    await expect(resolve(id, { action: "match", journalEntryId: "82" })).rejects.toMatchObject({ status: 409 });
    expect(await bookings(id)).toEqual([]);
    expect((await posting(id)).matchState).toBe("UNBOOKED");
  });

  describe("a retry whose create lands between finance's read and write", () => {
    /** A gift whose first create never reached the books, and the retry to land once, unanswered. */
    async function failedGiftAndRetry() {
      await switchOn();
      const id = await acceptedGift();
      await retrySpent(id);
      qbo.refuseCreate = true;
      await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ failed: 1 });
      qbo.refuseCreate = false;
      const attemptedAt = (await posting(id)).qbCreateAttemptedAt;
      expect(attemptedAt).not.toBeNull();
      const retry = async () => {
        qbo.duringByIdRead = qbo.afterSinceRead = null;
        qbo.dropAfterCreate = true;
        await expect(retryStuckItem({ id: `receipt ${id}`, step: "QuickBooks posting" })).rejects.toMatchObject({ status: 503 });
        qbo.dropAfterCreate = false;
      };
      return { id, attemptedAt, retry };
    }

    it("refuses a skip, which then links the landed entry", async () => {
      const { id, attemptedAt, retry } = await failedGiftAndRetry();
      qbo.afterSinceRead = retry;
      await expect(resolve(id, { action: "skip", basis: "not_to_book", reason: "looks unbooked" })).rejects.toMatchObject({ status: 409 });
      expect(qbo.posts).toHaveLength(1);
      expect(await posting(id)).toMatchObject({ matchState: "NEEDS_FINANCE", qbCreateAttemptedAt: attemptedAt });
      expect(await bookings(id)).toEqual([]);

      expect(await resolve(id, { action: "skip", basis: "not_to_book", reason: "looks unbooked" })).toMatchObject({ qbState: "CREATED" });
      expect(await bookings(id)).toMatchObject([{ side: "journal", qbTxnId: "9000" }]);
    });

    it("refuses a match, which then links the landed entry", async () => {
      const { id, retry } = await failedGiftAndRetry();
      qbo.journals.push(handJournal("82", [["Credit", "400", 33], ["Debit", "600", 33]]));
      qbo.duringByIdRead = retry;
      await expect(resolve(id, { action: "match", journalEntryId: "82" })).rejects.toMatchObject({ status: 409 });
      expect(await bookings(id)).toEqual([]);

      expect(await resolve(id, { action: "match", journalEntryId: "82" })).toMatchObject({ qbState: "CREATED" });
      expect(await bookings(id)).toMatchObject([{ side: "journal", qbTxnId: "9000" }]);
    });
  });

  it("a skipped gift stays in the queue while it carries a note, such as the sweep's stray entry", async () => {
    const id = await unbookedGift();
    await resolve(id, { action: "skip", basis: "booked_by_hand", reason: "Booked by hand" });
    expect(await inKindAcceptService.listQueue(orgId, FINANCE)).toEqual([]);
    const qbNote = "QuickBooks JournalEntry 9100 carries this gift's key but is not linked to it; void it or link it";
    await db.inKindPosting.update({ where: { orgId_source_giftId: { orgId, source: "receipt", giftId: id } }, data: { qbNote } });
    expect(await inKindAcceptService.listQueue(orgId, FINANCE)).toMatchObject([{ id, state: null, waitingOn: [], qbState: "DISMISSED", qbNote }]);
  });

  it("clear answers a note, audited with the stray entry it names, and the sweep never notes that entry again", async () => {
    await switchOn();
    const id = await acceptedGift();
    await runInKindQbPosting(orgId);
    const key = inKindKey("receipt", id);
    qbo.journals.push({ Id: "9100", TxnDate: "2026-10-20", TotalAmt: 33, PrivateNote: `[checkin-test] [checkin:${key}]` });
    qbo.createTimes.set("9100", new Date());
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ sweep: { flagged: 1 } });
    expect(await inKindAcceptService.listQueue(orgId, FINANCE)).toMatchObject([{ id, qbState: "CREATED", qbNote: expect.stringMatching(/JournalEntry 9100/) }]);

    await expect(resolve(id, { action: "clear", reason: " " })).rejects.toMatchObject({ status: 400 });
    expect(await resolve(id, { action: "clear", reason: "Voided 9100 in QuickBooks" })).toMatchObject({ qbState: "CREATED", qbNote: null });
    const [cleared] = await events("IN_KIND_QB_NOTE_CLEARED");
    expect(cleared).toMatchObject({ actorUserId: FINANCE });
    expect(JSON.parse(cleared.payload ?? "{}")).toMatchObject({ reason: "Voided 9100 in QuickBooks", answeredEntries: ["JournalEntry:9100"] });
    expect(await inKindAcceptService.listQueue(orgId, FINANCE)).toEqual([]);

    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ sweep: { flagged: 0 } });
    expect((await posting(id)).qbNote).toBeNull();
    await expect(resolve(id, { action: "clear", reason: "again" })).rejects.toMatchObject({ status: 409 });
  });

  it("skip and match look first for the app's own entry and link it instead", async () => {
    await switchOn();
    const id = await acceptedGift();
    await retrySpent(id);
    qbo.dropAfterCreate = true;
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ failed: 1 });
    qbo.dropAfterCreate = false;

    expect(await resolve(id, { action: "skip", basis: "not_to_book", reason: "looks unbooked" })).toMatchObject({ qbState: "CREATED" });
    expect(await bookings(id)).toMatchObject([{ side: "journal", qbTxnId: "9000", matchState: "CREATED" }]);
    expect(qbo.posts).toHaveLength(1);
  });
  it("holds a gift with a line no rule resolves, naming the line; finance sets its account and books it", async () => {
    await switchOn();
    unruled.add(LATHE_GTIN);
    const id = await acceptedGift();
    const [paper, lathe] = await lineIds(id);

    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ posted: 0, needs_finance: 1 });
    expect(qbo.posts).toHaveLength(0);
    expect(await posting(id)).toMatchObject({ matchState: "NEEDS_ACCOUNT", qbNote: expect.stringMatching(/Lathe: No account rule covers this part/) });

    const row = await resolve(id, { action: "set-account", lineId: lathe, quickBooksAccountId: "610" });
    expect(row.lines).toEqual([expect.objectContaining({ id: paper, quickBooksAccountId: null }), expect.objectContaining({ id: lathe, quickBooksAccountId: "610" })]);
    expect(JSON.parse((await events("IN_KIND_LINE_ACCOUNT_SET")).at(-1)?.payload ?? "{}")).toMatchObject({ lineId: lathe, from: null, to: "610" });

    await expect(resolve(id, { action: "book" })).resolves.toMatchObject({ qbState: "CREATED" });
    expect(qbo.posts[0].body.Line.map((l) => [l.JournalEntryLineDetail.PostingType, l.JournalEntryLineDetail.AccountRef.value, l.Amount])).toEqual([
      ["Credit", "400", 33],
      ["Debit", "600", 11],
      ["Debit", "610", 22],
    ]);
  });

  it("books a gift held for a line's account on the drain's next run once a rule covers the line, with no action from finance", async () => {
    await switchOn();
    unruled.add(LATHE_GTIN);
    const id = await acceptedGift();
    await runInKindQbPosting(orgId);
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ posted: 0, needs_finance: 1 });
    expect(await posting(id)).toMatchObject({ matchState: "NEEDS_ACCOUNT" });

    unruled.clear();
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ posted: 1 });
    expect(await posting(id)).toMatchObject({ matchState: "CREATED", qbNote: null });
    expect(qbo.posts[0].body.Line.map((l) => l.JournalEntryLineDetail.AccountRef.value)).toEqual(["400", "600", "600"]);
  });

  it("never retries a gift held for anything other than a line's account", async () => {
    await switchOn();
    const id = await acceptedGift();
    await db.inKindPosting.upsert({
      where: { orgId_source_giftId: { orgId, source: "receipt", giftId: id } },
      create: { orgId, source: "receipt", giftId: id, matchState: "NEEDS_FINANCE", qbNote: "Finance's to decide" },
      update: { matchState: "NEEDS_FINANCE", qbNote: "Finance's to decide" },
    });
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ posted: 0, waiting: 1 });
    expect(await posting(id)).toMatchObject({ matchState: "NEEDS_FINANCE", qbNote: "Finance's to decide" });
    expect(qbo.posts).toHaveLength(0);
  });

  it("holds a line whose account a books-map role books to, without trying the write", async () => {
    accounts = { ...ACCOUNTS, SHOPIFY_FEES: "610" };
    await switchOn();
    unruled.add(LATHE_GTIN);
    const id = await acceptedGift();
    const [, lathe] = await lineIds(id);
    await runInKindQbPosting(orgId);
    await resolve(id, { action: "set-account", lineId: lathe, quickBooksAccountId: "610" });

    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ posted: 0, failed: 0 });
    expect(await posting(id)).toMatchObject({ matchState: "NEEDS_ACCOUNT", qbNote: expect.stringMatching(/Lathe: .*books-map role's account/) });
  });

  it("refuses to set donated equipment's account to one that is not a fixed asset", async () => {
    await switchOn();
    unruled.add(LATHE_GTIN);
    const id = await acceptedGift();
    const [, lathe] = await lineIds(id);
    await decideCapital(id, [lathe]);
    await runInKindQbPosting(orgId);

    await expect(resolve(id, { action: "set-account", lineId: lathe, quickBooksAccountId: "600" })).rejects.toMatchObject({
      status: 400,
      code: "quickbooks-list-stale",
      message: "Donated equipment takes a Fixed Asset account; QuickBooks' list in the app shows Supplies as Expense. If you changed it in QuickBooks, press Update now, then save again.",
    });
    expect(await events("IN_KIND_LINE_ACCOUNT_SET")).toHaveLength(0);
  });

  it("sets a line's account only on a gift the drain handed to finance, and only a line of that gift", async () => {
    const ok = (v: unknown) => InKindQbResolveInputSchema.safeParse(v).success;
    expect(ok({ action: "set-account", lineId: 1, quickBooksAccountId: "610" })).toBe(true);
    expect(ok({ action: "set-account", lineId: 1, quickBooksAccountId: "Supplies" })).toBe(false);
    await switchOn();
    const waiting = await acceptedGift();
    const [line] = await lineIds(waiting);
    await expect(resolve(waiting, { action: "set-account", lineId: line, quickBooksAccountId: "610" })).rejects.toMatchObject({ status: 409 });

    unruled.add(LATHE_GTIN);
    await runInKindQbPosting(orgId);
    const held = await acceptedGift();
    await runInKindQbPosting(orgId);
    await expect(resolve(held, { action: "set-account", lineId: line, quickBooksAccountId: "610" })).rejects.toMatchObject({ status: 404 });
  });
});

describeDb("in-kind drain settings", () => {
  const set = (data: { qbMatchWindowDays?: number; qbMaxCreatesPerRun?: number }) =>
    db.donationOrgSettings.upsert({ where: { orgId }, create: { orgId, ...data }, update: data });
  const clearingPair = (date: string) => {
    qbo.deposits.push({ Id: "51", TxnDate: date, TotalAmt: 33, DepositToAccountRef: { value: "290" } });
    qbo.purchases.push({ Id: "52", TxnDate: date, TotalAmt: 33, AccountRef: { value: "290" } });
  };

  it("stops at the org's per-run limit", async () => {
    await switchOn();
    await set({ qbMaxCreatesPerRun: 1 });
    await acceptedGift();
    await acceptedGift();

    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ posted: 1, capped: true });
  });

  it("under the per-run limit, books the oldest gift date first, whatever order the gifts were accepted in", async () => {
    await switchOn();
    await set({ qbMaxCreatesPerRun: 1 });
    const older = await acceptedGift({ date: "2026-10-01" });
    const newer = await acceptedGift({ date: "2026-10-25" });
    await db.inKindDonation.update({ where: { id: newer }, data: { moneyReceivedAt: new Date(Date.now() - 20_000) } });
    await db.inKindDonation.update({ where: { id: older }, data: { moneyReceivedAt: new Date(Date.now() - 10_000) } });

    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ posted: 1, capped: true });
    expect((await bookings(older)).length).toBeGreaterThan(0);
    expect(await bookings(newer)).toEqual([]);
  });

  it("under the per-run limit, books the gift held longest first among gifts of one date, across receipt gifts and gifts without one", async () => {
    await switchOn();
    await set({ qbMaxCreatesPerRun: 1 });
    const later = await acceptedGift();
    const earlier = await acceptedGift();
    const manual = await zeroLineManualGift([3000]);
    const ago = (seconds: number) => new Date(Date.now() - seconds * 1000);
    await db.inKindDonation.update({ where: { id: later }, data: { moneyReceivedAt: ago(10) } });
    await db.inKindDonation.update({ where: { id: earlier }, data: { moneyReceivedAt: ago(20) } });
    await db.manualInKindDonation.update({ where: { id: manual }, data: { recordedAt: ago(30) } });
    const booked = async () => (await db.inKindBooking.findMany({ where: { orgId }, select: { source: true, giftId: true }, distinct: ["source", "giftId"] })).map((b) => `${b.source}:${b.giftId}`);

    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ posted: 1, capped: true });
    expect(await booked()).toEqual([`manual:${manual}`]);
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ posted: 1, capped: true });
    expect((await booked()).sort()).toEqual([`manual:${manual}`, `receipt:${earlier}`].sort());
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ posted: 1, capped: false });
    expect(await booked()).toHaveLength(3);
  });

  it("lists each gift the drain will create, ready from when the app first held it; booked, still-reviewed and pre-switch-on gifts are left out", async () => {
    const before = await acceptedGift();
    await db.inKindDonation.update({ where: { id: before }, data: { moneyReceivedAt: new Date("2026-01-01T00:00:00Z") } });
    await set({ qbMaxCreatesPerRun: 1 });
    await switchOn();
    expect(await inKindWaitingToPost(orgId)).toEqual([]);
    const booked = await acceptedGift();
    const waiting = await acceptedGift();
    const readyAt = new Date(Date.now() - 1000);
    await db.inKindDonation.update({ where: { id: booked }, data: { moneyReceivedAt: new Date(Date.now() - 2000) } });
    await db.inKindDonation.update({ where: { id: waiting }, data: { moneyReceivedAt: readyAt } });
    const reviewed = await acceptedGift();
    await db.inKindDonation.update({ where: { id: reviewed }, data: { capitalReviewNeeded: true } });

    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ posted: 1, capped: true });
    expect(await inKindWaitingToPost(orgId)).toEqual([{ id: `receipt:${waiting}`, readyAt }]);
  });

  it("leaves out gifts the drain will not take: unbooked, held for finance, or stuck after a failed post", async () => {
    await switchOn();
    const waiting = await acceptedGift();
    const held = [["UNBOOKED", await acceptedGift()], ["NEEDS_FINANCE", await acceptedGift()], ["POST_FAILED", await acceptedGift()]] as const;
    for (const [matchState, giftId] of held) {
      const qbFirstFailedAt = matchState === "POST_FAILED" ? new Date() : null;
      await db.inKindPosting.create({ data: { orgId, source: "receipt", giftId, matchState, qbFirstFailedAt } });
    }

    expect((await inKindWaitingToPost(orgId)).map((r) => r.id)).toEqual([`receipt:${waiting}`]);
  });

  it("lists nothing while the lane is off", async () => {
    await acceptedGift();

    expect(await inKindWaitingToPost(orgId)).toEqual([]);
  });

  it("looks for finance's pair only within the org's match window", async () => {
    await switchOn();
    await set({ qbMatchWindowDays: 1 });
    await acceptedGift();
    clearingPair("2026-10-22");

    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ matched: 0, posted: 1 });
  });

  it("finds finance's pair anywhere in a widened match window", async () => {
    await set({ qbMatchWindowDays: 30 });
    await acceptedGift();
    clearingPair("2026-11-15");

    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ matched: 1 });
  });

  it("reads the same defaults with no settings row as a new row's columns give", async () => {
    await expect(readDonationSettings(db, orgId)).resolves.toEqual(DEFAULT_DONATION_SETTINGS);
    await db.donationOrgSettings.create({ data: { orgId } });
    await expect(readDonationSettings(db, orgId)).resolves.toEqual(DEFAULT_DONATION_SETTINGS);
  });

  it("answers a save with the per-run limit as read, a stored one above 100 as 100", async () => {
    await db.donationOrgSettings.create({ data: { orgId, qbMaxCreatesPerRun: 1_000 } });
    await expect(updateDonationSettings(orgId, { qbMatchWindowDays: 3 }, { isFinance: true, isBoard: false }, ACTOR)).resolves.toEqual({ qbMatchWindowDays: 3, qbMaxCreatesPerRun: 100 });
  });

  it("refuses finance raising the per-run limit, saving and recording nothing", async () => {
    await set({ qbMatchWindowDays: 7, qbMaxCreatesPerRun: 25 });
    const before = await db.donationOrgSettings.findUniqueOrThrow({ where: { orgId } });

    await expect(updateDonationSettings(orgId, { qbMatchWindowDays: 3, qbMaxCreatesPerRun: 26 }, { isFinance: true, isBoard: false }, ACTOR)).rejects.toMatchObject({
      status: 403,
      message: "Raising qbMaxCreatesPerRun takes the board",
    });

    await expect(db.donationOrgSettings.findUniqueOrThrow({ where: { orgId } })).resolves.toEqual(before);
    await expect(db.workflowEvent.count()).resolves.toBe(0);
  });

  it("records a change with its before and after", async () => {
    await updateDonationSettings(orgId, { qbMatchWindowDays: 3 }, { isFinance: true, isBoard: false }, ACTOR);

    await expect(readDonationSettings(db, orgId)).resolves.toEqual({ qbMatchWindowDays: 3, qbMaxCreatesPerRun: 25 });
    const event = await db.workflowEvent.findFirstOrThrow({ where: { orgId, eventType: "SETTINGS_UPDATED" } });
    expect(JSON.parse(event.payload ?? "")).toEqual({ before: { qbMatchWindowDays: 7 }, after: { qbMatchWindowDays: 3 } });
  });
});

describeDb("in-kind QuickBooks drift", () => {
  const pair = (id: string, date = "2026-10-21") => {
    qbo.deposits.push({ Id: id, TxnDate: date, TotalAmt: 33, DepositToAccountRef: { value: "290" } } as QboDeposit);
    qbo.purchases.push({ Id: `${id}1`, TxnDate: date, TotalAmt: 33, AccountRef: { value: "290" } } as QboPurchase);
  };
  const booked = async () => {
    await switchOn();
    const id = await acceptedGift();
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ posted: 1 });
    return id;
  };

  it("leaves an unchanged journal entry and clearing pair booked", async () => {
    await switchOn();
    pair("700");
    const matched = await acceptedGift();
    await runInKindQbPosting(orgId);
    expect((await posting(matched)).matchState).toBe("MATCHED");
    await acceptedGift({ date: "2026-10-01", totalCents: 4400 });
    await runInKindQbPosting(orgId);
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ drift: { checked: 2, drifted: 0 } });
    expect(await inKindAcceptService.listQueue(orgId, FINANCE)).toEqual([]);
  });

  it.each([
    ["a changed amount", (j: QboJournalEntry) => void (j.TotalAmt = 30), /amount/],
    ["a voided entry", (j: QboJournalEntry) => void (j.TotalAmt = 0), /amount/],
    ["a changed date", (j: QboJournalEntry) => void (j.TxnDate = "2026-10-25"), /date/],
    ["a lost key", (j: QboJournalEntry) => void (j.PrivateNote = "edited"), /key/],
  ])("moves a gift to DRIFT on %s, audited, on finance's queue", async (_name, edit, field) => {
    const id = await booked();
    edit(qbo.journals[0]);
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ drift: { checked: 1, drifted: 1 } });
    expect((await posting(id)).matchState).toBe("DRIFT");
    expect((await posting(id)).qbNote).toMatch(field);
    expect(await bookings(id)).toMatchObject([{ side: "journal", matchState: "DRIFT" }]);
    expect(await events("IN_KIND_QB_DRIFT")).toHaveLength(1);
    expect(await inKindAcceptService.listQueue(orgId, FINANCE)).toMatchObject([{ id, qbState: "DRIFT", revenueBooking: "DRIFT", expenseBooking: "DRIFT" }]);
  });

  it("moves a gift to DRIFT when its entry is gone", async () => {
    const id = await booked();
    qbo.journals = [];
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ posted: 0, drift: { drifted: 1 } });
    expect((await posting(id)).matchState).toBe("DRIFT");
    expect((await posting(id)).qbNote).toMatch(/missing/);
    expect(qbo.posts).toHaveLength(1);
  });

  it("sees a re-dated Purchase of a clearing pair", async () => {
    await switchOn();
    pair("700");
    const id = await acceptedGift();
    await runInKindQbPosting(orgId);
    qbo.purchases[0].TxnDate = "2026-10-26";
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ drift: { drifted: 1 } });
    expect((await posting(id)).qbNote).toMatch(/Purchase 7001 date/);
  });

  it("takes a booking with no stored date from the read, or from its posting, raising nothing", async () => {
    await switchOn();
    pair("700");
    const id = await acceptedGift();
    await runInKindQbPosting(orgId);
    await db.inKindBooking.updateMany({ where: { giftId: id }, data: { bookedTxnDate: null } });
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ drift: { drifted: 0 } });
    const rows = await bookings(id);
    expect(rows.find((b) => b.side === "expense")?.bookedTxnDate).toBe("2026-10-21");
    expect(rows.find((b) => b.side === "revenue")?.bookedTxnDate).toBeNull();
  });

  it("treats a failed read as no answer, not as a missing entry", async () => {
    const id = await booked();
    qbo.journals = [];
    qbo.duringByIdRead = async () => {
      throw new Error("connection refused");
    };
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ drift: { failed: true } });
    expect((await posting(id)).matchState).toBe("CREATED");
  });

  it("checks at most the cap in one run", async () => {
    await switchOn();
    for (let i = 0; i < MAX_DRIFT_CHECKS_PER_RUN + 1; i++) await acceptedGift();
    await runInKindQbPosting(orgId);
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ drift: { checked: MAX_DRIFT_CHECKS_PER_RUN } });
  });

  it("holds a drifted gift: no post, no book, on the queue after its note is cleared", async () => {
    const id = await booked();
    qbo.journals[0].TotalAmt = 30;
    await runInKindQbPosting(orgId);
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ posted: 0, waiting: 0, drift: { checked: 0 } });
    await expect(resolve(id, { action: "book" })).rejects.toMatchObject({ status: 409 });
    await resolve(id, { action: "clear", reason: "Asked who edited it" });
    expect(await inKindAcceptService.listQueue(orgId, FINANCE)).toMatchObject([{ id, qbState: "DRIFT", qbNote: null }]);
    expect(qbo.posts).toHaveLength(1);
  });

  it("skip settles a drifted gift for good with a reason", async () => {
    const id = await booked();
    qbo.journals[0].TotalAmt = 30;
    await runInKindQbPosting(orgId);
    await expect(resolve(id, { action: "skip", basis: "not_to_book", reason: "Finance corrected the value" })).resolves.toMatchObject({ qbState: "DISMISSED", qbNote: null });
    expect(await inKindAcceptService.listQueue(orgId, FINANCE)).toEqual([]);
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ drift: { checked: 0 } });
  });

  const strayEntry = (id: number, entryId: string) => {
    qbo.journals.push({ Id: entryId, TxnDate: "2026-10-20", TotalAmt: 33, PrivateNote: `[checkin-test] [checkin:${inKindKey("receipt", id)}]` });
    qbo.createTimes.set(entryId, new Date());
  };

  it("a drifted gift with a stray entry shows both the drift and the stray entry, run after run", async () => {
    const id = await booked();
    qbo.journals[0].TotalAmt = 30;
    strayEntry(id, "9100");
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ sweep: { flagged: 1 }, drift: { drifted: 1 } });
    const note = (await posting(id)).qbNote;
    expect(note).toMatch(/Changed in QuickBooks since booking \(JournalEntry \S+ amount\)/);
    expect(note).toMatch(/JournalEntry 9100 carries this gift's key but is not linked/);

    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ sweep: { flagged: 0 } });
    expect((await posting(id)).qbNote).toBe(note);
  });

  it("skip answers the stray entry its note named: the sweep never notes it again, and still notes a new one", async () => {
    const id = await booked();
    qbo.journals[0].TotalAmt = 30;
    strayEntry(id, "9100");
    await runInKindQbPosting(orgId);
    await expect(resolve(id, { action: "skip", basis: "not_to_book", reason: "Voided 9100 and corrected the value" })).resolves.toMatchObject({ qbState: "DISMISSED", qbNote: null });
    const settled = (await events("IN_KIND_QB_SETTLED")).at(-1);
    expect(JSON.parse(settled?.payload ?? "{}")).toMatchObject({ manual: true, answeredEntries: ["JournalEntry:9100"] });

    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ sweep: { flagged: 0 } });
    expect((await posting(id)).qbNote).toBeNull();

    strayEntry(id, "9101");
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ sweep: { flagged: 1 } });
    expect((await posting(id)).qbNote).toBe("QuickBooks JournalEntry 9101 carries this gift's key but is not linked to it; void it or link it");
  });

  it("match leaves the stray entry it does not link unanswered, so the next sweep notes it again", async () => {
    const id = await booked();
    qbo.journals[0].TxnDate = "2026-10-25";
    strayEntry(id, "9100");
    await runInKindQbPosting(orgId);
    const entry = qbo.journals[0];
    entry.Line = [{ JournalEntryLineDetail: { PostingType: "Credit", AccountRef: { value: "400" } } }];
    await expect(resolve(id, { action: "match", journalEntryId: entry.Id })).resolves.toMatchObject({ qbState: "CREATED", qbNote: null });
    expect(JSON.parse((await events("IN_KIND_QB_SETTLED")).at(-1)?.payload ?? "{}")).not.toHaveProperty("answeredEntries");
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ sweep: { flagged: 1 } });
    expect((await posting(id)).qbNote).toBe("QuickBooks JournalEntry 9100 carries this gift's key but is not linked to it; void it or link it");
  });

  it("match answers no stray entry, so an entry a re-match lets go of is noted again", async () => {
    const id = await booked();
    const [own] = qbo.journals;
    const value = own.TotalAmt;
    const credit = [{ JournalEntryLineDetail: { PostingType: "Credit" as const, AccountRef: { value: "400" } } }];
    own.TotalAmt = 30;
    strayEntry(id, "9100");
    const stray = qbo.journals[1];
    Object.assign(stray, { TotalAmt: value, Line: credit });
    await runInKindQbPosting(orgId);
    await expect(resolve(id, { action: "match", journalEntryId: "9100" })).resolves.toMatchObject({ qbState: "CREATED", qbNote: null });
    expect(JSON.parse((await events("IN_KIND_QB_SETTLED")).at(-1)?.payload ?? "{}")).not.toHaveProperty("answeredEntries");

    Object.assign(own, { TotalAmt: value, Line: credit });
    stray.TotalAmt = 30;
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ drift: { drifted: 1 } });
    await expect(resolve(id, { action: "match", journalEntryId: own.Id })).resolves.toMatchObject({ qbState: "CREATED" });

    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ sweep: { flagged: 1 } });
    expect((await posting(id)).qbNote).toMatch(/JournalEntry 9100 carries this gift's key but is not linked/);
  });

  it("match relinks a drifted gift to its own re-dated entry, with the new date as the baseline", async () => {
    const id = await booked();
    qbo.journals[0].TxnDate = "2026-10-25";
    await runInKindQbPosting(orgId);
    const entry = qbo.journals[0];
    entry.Line = [{ JournalEntryLineDetail: { PostingType: "Credit", AccountRef: { value: "400" } } }];
    await expect(resolve(id, { action: "match", journalEntryId: entry.Id })).resolves.toMatchObject({ qbState: "CREATED", revenueBooking: "CREATED", qbNote: null });
    expect(await bookings(id)).toMatchObject([{ side: "journal", matchState: "CREATED", qbTxnId: entry.Id, bookedTxnDate: "2026-10-25" }]);
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ drift: { drifted: 0 } });
  });

  it("match moves a drifted gift from its journal entry to finance's replacement pair, and its own deposit may be matched again", async () => {
    const id = await booked();
    qbo.journals = [];
    await runInKindQbPosting(orgId);
    pair("700");
    await expect(resolve(id, { action: "match", depositId: "700", purchaseId: "7001" })).resolves.toMatchObject({ qbState: "MATCHED" });
    expect((await bookings(id)).map((b) => b.side)).toEqual(["expense", "revenue"]);

    qbo.purchases[0].TxnDate = "2026-10-26";
    await runInKindQbPosting(orgId);
    await expect(resolve(id, { action: "match", depositId: "700", purchaseId: "7001" })).resolves.toMatchObject({ qbState: "MATCHED" });
  });
});

describeDb("in-kind drain — a QuickBooks throttle", () => {
  it("tries a throttled gift once more, ends the run at the second throttle, and leaves every gift unstuck; the next run books them", async () => {
    await switchOn();
    const gifts = [await acceptedGift(), await acceptedGift()];
    qbo.createAnswer = () => ({ status: 429 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ throttled: 2, failed: 0, posted: 0 });
    expect(warn).toHaveBeenCalledWith("[bulk-donation] qb_drain_throttled", { remaining: 2 });
    warn.mockRestore();
    for (const id of gifts) expect((await posting(id).catch(() => null))?.qbFirstFailedAt ?? null).toBeNull();
    expect(failures).toEqual([]);
    expect(await stuckItems()).toEqual([]);

    qbo.createAnswer = null;
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ posted: 2, throttled: 0 });
  });

  it("a throttled book answers 503 and leaves the gift where finance had it", async () => {
    await switchOn();
    const id = await acceptedGift();
    rulesThrow = new Error("rules exploded");
    await runInKindQbPosting(orgId);
    const { qbFirstFailedAt, qbNote } = await posting(id);
    rulesThrow = null;
    qbo.createAnswer = () => ({ status: 429 });

    await expect(resolve(id, { action: "book" })).rejects.toMatchObject({ status: 503, message: expect.stringContaining("slow down") });
    expect(await posting(id)).toMatchObject({ matchState: "NEEDS_FINANCE", qbFirstFailedAt, qbNote, claimedAt: null });
  });

  it("a throttled read for the gift's own earlier entry leaves it as it was, not stuck", async () => {
    await switchOn();
    const id = await acceptedGift();
    await retrySpent(id);
    qbo.dropAfterCreate = true;
    await runInKindQbPosting(orgId);
    qbo.dropAfterCreate = false;
    const before = await posting(id);
    qbo.sinceReadStatus = 429;

    await expect(retryStuckItem({ id: `receipt ${id}`, step: "QuickBooks posting" })).rejects.toMatchObject({ status: 503 });
    expect(await posting(id)).toMatchObject({ matchState: before.matchState, qbFirstFailedAt: before.qbFirstFailedAt, claimedAt: null });
  });
});

describeDb("in-kind drain — one retry for a transient failure", () => {
  beforeEach(() => void vi.spyOn(console, "warn").mockImplementation(() => {}));

  it("a 5xx leaves the gift for the next run, which books it; finance never sees it", async () => {
    await switchOn();
    const id = await acceptedGift();
    qbo.createAnswer = (n) => (n === 0 ? { status: 503 } : null);

    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ waiting: 1, failed: 0 });
    expect(await posting(id)).toMatchObject({ matchState: "POST_FAILED", claimedAt: null, qbFirstFailedAt: null, qbLastError: null, qbTransientFailures: 1 });
    expect(await stuckItems()).toEqual([]);

    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ posted: 1 });
    expect(await posting(id)).toMatchObject({ matchState: "CREATED", qbTransientFailures: 0 });
    expect(failures).toEqual([]);
  });

  it("a second 5xx on the retry leaves the gift stuck for finance", async () => {
    await switchOn();
    const id = await acceptedGift();
    qbo.createAnswer = () => ({ status: 503 });

    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ waiting: 1 });
    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ failed: 1 });
    expect(await posting(id)).toMatchObject({ matchState: "NEEDS_FINANCE", qbFirstFailedAt: expect.any(Date) });
    expect(failures).toEqual([expect.objectContaining({ lane: "in-kind-posting", kind: "system" })]);
  });

  it("a refusal is stuck on the first run, with no retry", async () => {
    await switchOn();
    const id = await acceptedGift();
    qbo.createAnswer = () => ({ status: 400, codes: ["6000"] });

    await expect(runInKindQbPosting(orgId)).resolves.toMatchObject({ failed: 1, waiting: 0 });
    expect(await posting(id)).toMatchObject({ matchState: "NEEDS_FINANCE", qbTransientFailures: 0 });
  });

  it("finance's book gets no automatic retry: a 5xx answers at once", async () => {
    await switchOn();
    const id = await acceptedGift();
    qbo.createAnswer = () => ({ status: 400, codes: ["6000"] });
    await runInKindQbPosting(orgId);
    qbo.createAnswer = () => ({ status: 503 });

    await expect(resolve(id, { action: "book" })).rejects.toMatchObject({ status: 503 });
    expect(await posting(id)).toMatchObject({ matchState: "NEEDS_FINANCE", qbTransientFailures: 0 });
  });
});
