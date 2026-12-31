/**
 * A gift without a receipt from capital review to its QuickBooks journal entry, and the drain's
 * answers when QuickBooks already holds an entry with the gift's key.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { ServiceError } from "@checkin/component-kit";
import { formatGtinDisplay } from "@checkin/gtin";
import { Pacer, QuickBooksClient, type QboAccount, type QboJournalEntry } from "@checkin/quickbooks";
import { type CompletedReceipt, DEFAULT_CURRENCY } from "@checkin/receipt-types";
import { describeDb } from "../helpers/db";
import { db } from "../../db";
import { configureBulkDonation } from "../../runtime";
import { ingestInKind, recordInKindWithoutReceipt } from "../../inKind";
import { inKind } from "../../routes";
import { inKindKey, runInKindQbPosting } from "../../lib/in-kind-poster";
import { resolveInKindQb } from "../../lib/in-kind-resolve";
import type { InKindQbResolveInput } from "../../lib/in-kind-schemas";
import { inKindAcceptService } from "../../services/inKindAcceptService";
import { retryStuckItem, stuckItems } from "../../stuckItems";
import type { CapitalReview, DonorLetter } from "../../contract";
import { TEST_ORG_ID } from "../helpers/factories";

const orgId = TEST_ORG_ID;
const FINANCE = 10;
const RECORDER = 30;
const PAPER = "0012345678905";
const LATHE = "0011111111116";
const ACTOR = { actorUserId: FINANCE, actorUsername: "finance", correlationId: null };
const ACCOUNTS: QboAccount[] = [
  { Id: "400", Name: "In-kind income", FullyQualifiedName: "In-kind income", AccountType: "Other Income", Active: true },
  { Id: "600", Name: "Supplies", FullyQualifiedName: "Supplies", AccountType: "Expense", Active: true },
  { Id: "610", Name: "Materials", FullyQualifiedName: "Materials", AccountType: "Cost of Goods Sold", Active: true },
  { Id: "150", Name: "Equipment", FullyQualifiedName: "Equipment", AccountType: "Fixed Asset", Active: true },
];

/** Saves what finance sends, line by line; the expense library owns the real checks. */
const REVIEW: CapitalReview = {
  designationInput: z.object({ lineItems: z.array(z.object({ lineItemId: z.number(), isCapital: z.boolean(), capitalBudgetOwnerId: z.number().optional() })) }),
  periodInput: z.object({ items: z.array(z.object({ lineItemId: z.number(), depreciationYears: z.number(), budgetOwnerId: z.number() })) }),
  async designate(store, { lineItems }) {
    for (const before of await store.lines()) {
      const line = lineItems.find((l) => l.lineItemId === before.id);
      await store.save("designated", { ...before, isCapital: line?.isCapital === true, budgetOwnerId: line?.capitalBudgetOwnerId ?? null }, before);
    }
  },
  async setPeriod(store, { items }) {
    for (const before of await store.lines()) {
      const item = items.find((i) => i.lineItemId === before.id);
      if (item) await store.save("period_set", { ...before, isCapital: true, depreciationYears: item.depreciationYears, budgetOwnerId: item.budgetOwnerId }, before);
    }
  },
};

type PostedLine = { Amount: number; JournalEntryLineDetail: { PostingType: string; AccountRef: { value: string } } };
let journals: QboJournalEntry[];
let posted: [string, string, number][][];
let closeDate: string | null;
/** Runs while QuickBooks answers the read a journal match is made from. */
let onJournalRead: () => Promise<void>;
let capitalNeeded: boolean;
let registerFails: boolean;
/** Parts no account rule covers. */
let unruled: string[];
let catalogDown: boolean;
let alertFails: boolean;
let letters: DonorLetter[];

async function quickBooks(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { intuit_tid: "tid" } });
  if (init?.method === "POST") {
    const body = JSON.parse(String(init.body)) as { TxnDate: string; PrivateNote: string; Line: PostedLine[] };
    posted.push(body.Line.map((l) => [l.JournalEntryLineDetail.PostingType, l.JournalEntryLineDetail.AccountRef.value, l.Amount]));
    const Id = String(9000 + posted.length);
    journals.push({ Id, TxnDate: body.TxnDate, TotalAmt: body.Line.reduce((sum, l) => sum + l.Amount, 0) / 2, PrivateNote: body.PrivateNote });
    return json({ JournalEntry: { Id } });
  }
  const query = new URL(String(input)).searchParams.get("query") ?? "";
  if (query.includes("FROM Preferences")) return json({ QueryResponse: { Preferences: [{ AccountingInfoPrefs: closeDate ? { BookCloseDate: closeDate } : {} }] } });
  if (query.includes("FROM Account")) return json({ QueryResponse: { Account: ACCOUNTS } });
  if (!query.includes("FROM JournalEntry")) return json({ QueryResponse: {} });
  if (query.includes("TxnDate >=")) await onJournalRead();
  return json({ QueryResponse: { JournalEntry: journals } });
}

beforeEach(async () => {
  await db.workflowEvent.deleteMany({});
  await db.inKindDonation.deleteMany({});
  await db.manualInKindDonation.deleteMany({});
  await db.inKindSyncMark.deleteMany({});
  await db.inKindBooking.deleteMany({});
  await db.inKindPosting.deleteMany({});
  await db.inKindDonorLetter.deleteMany({});
  await db.donationOrgSettings.deleteMany({});
  journals = [];
  posted = [];
  closeDate = "2026-06-30";
  onJournalRead = async () => {};
  capitalNeeded = false;
  registerFails = false;
  unruled = [];
  catalogDown = false;
  alertFails = false;
  letters = [];
  vi.stubGlobal("fetch", vi.fn(quickBooks));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const client = new QuickBooksClient({ current: async () => "tok" }, { env: "sandbox", realmId: "123" }, new Pacer({ perSecond: 1e6, maxInFlight: 1e6 }));
  configureBulkDonation({
    auth: { getPrincipal: async () => ({ id: FINANCE, name: "finance" }) },
    org: async () => ({ id: orgId, name: "Test Org" }),
    owners: { list: async () => [{ id: 1, name: "Robotics", archivedAt: null, quickBooksClassId: "C1" }] },
    catalog: {
      search: async () => [],
      getItem: async (gtin13) => {
        if (catalogDown) throw new Error("catalog down");
        return { gtin13, name: "Catalog item" };
      },
    },
    inventory: { apply: async () => undefined, failureReason: async () => null },
    inKind: {
      financeHolders: async () => [FINANCE],
      boardMembers: async () => [],
      householdsOf: async (ids) => new Map(ids.map((id) => [id, [id]])),
      householdsSharingSurname: async (checks) => checks.map(() => false),
      bucketsApprovedBy: async () => [],
      largeValueCents: async () => 50_000,
    },
    donorLetters: {
      post: async (letter) => {
        letters.push(letter);
        return "handed_over";
      },
      held: async () => false,
      states: async () => new Map(),
    },
    capital: {
      reviewNeeded: async () => capitalNeeded,
      review: REVIEW,
      register: async (_org, line) => {
        if (registerFails) throw new ServiceError(503, "register down");
        return [`ITFA${line.giftLineId}`];
      },
    },
    partAccounts: {
      resolve: async (_org, parts) => parts.map((p) => (unruled.includes(p.gtin13) ? { lineId: p.lineId, reason: "No account rule covers this part" } : { lineId: p.lineId, accountId: p.isCapital ? "150" : "600" })),
    },
    quickBooksAccounts: async () => ACCOUNTS.map((a) => ({ id: a.Id, name: a.FullyQualifiedName, accountType: a.AccountType ?? "", active: true })),
    inKindQb: {
      client: async () => client,
      booksMap: { accounts: async () => ({ INKIND_INCOME: "400", INKIND_CLEARING: "290", BENEVITY_BANK: "35" }), classes: async () => new Map([[1, "77"]]) },
      sweepIncomplete: async () => {
        if (alertFails) throw new Error("alert down");
      },
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Switches the lane on, so gifts recorded afterwards book on their own. */
const switchOn = () => runInKindQbPosting(orgId, new Date(Date.now() - 60_000));

/** A gift of paper at $30 and a lathe at $20, recorded without a receipt and accepted by finance; `beforeAccept` runs between the two. */
async function acceptedGift(beforeAccept = () => {}): Promise<{ id: number; paper: number; lathe: number }> {
  const { id } = await recordInKindWithoutReceipt(
    {
      donor: { firstName: "Jane", lastName: "Doe", companyName: null, email: "donor@example.org", noEmail: false },
      donationDate: "2026-10-20",
      lines: [{ gtin13: PAPER, quantity: 1 }, { gtin13: LATHE, quantity: 1 }],
    },
  );
  await db.manualInKindDonation.update({ where: { id }, data: { recordedByUserId: RECORDER } });
  const lines = await db.manualInKindDonationLine.findMany({ where: { donationId: id } });
  const line = (gtin13: string) => lines.find((l) => l.gtin13 === gtin13)?.id ?? 0;
  const [paper, lathe] = [line(PAPER), line(LATHE)];
  beforeAccept();
  await inKindAcceptService.decide(
    "manual",
    id,
    { outcome: "accept", bucketId: 1, confirmOutsideDonorHousehold: true, confirmGoodsReceived: true, lineValues: [{ lineId: paper, valueCents: 3000 }, { lineId: lathe, valueCents: 2000 }] },
    ACTOR,
  );
  return { id, paper, lathe };
}

const postingOf = (id: number) => db.inKindPosting.findUniqueOrThrow({ where: { orgId_source_giftId: { orgId, source: "manual", giftId: id } } });
const resolve = (id: number, input: InKindQbResolveInput) => resolveInKindQb(orgId, "manual", id, input, ACTOR);
const call = (id: number, body: unknown) => ({ req: new Request("http://app.test/api/donations", { method: "POST", body: JSON.stringify(body) }), params: { id: String(id) } });
const keyed = (id: number, Id: string): QboJournalEntry => ({ Id, TxnDate: "2026-10-20", TotalAmt: 50, PrivateNote: `[checkin:${inKindKey("manual", id)}]` });

describeDb("a gift without a receipt, on to its journal entry", () => {
  it("books donated equipment as an asset, and not before its registration succeeds", async () => {
    await switchOn();
    capitalNeeded = true;
    const { id, paper, lathe } = await acceptedGift();
    await inKind.capitalReview("manual")(call(id, { lineItems: [{ lineItemId: paper, isCapital: false }, { lineItemId: lathe, isCapital: true, capitalBudgetOwnerId: 1 }] }));
    const reply = await inKind.setDepreciationCycle("manual")(call(id, { items: [{ lineItemId: lathe, depreciationYears: 7, budgetOwnerId: 1 }] }));
    expect(reply.ManualInKindDonationLine).toEqual([
      expect.objectContaining({ id: paper, isCapital: false, depreciationYears: null }),
      expect.objectContaining({ id: lathe, isCapital: true, depreciationYears: 7, capitalBucketId: 1, capitalDecidedByUserId: FINANCE }),
    ]);

    registerFails = true;
    expect(await runInKindQbPosting(orgId)).toMatchObject({ posted: 0, capital: { registered: 0, failed: 1 } });
    expect(posted).toEqual([]);
    const stuck = { id: `manual ${id}`, step: "capital asset registration" };
    expect(await stuckItems()).toEqual([expect.objectContaining(stuck)]);
    expect(await db.manualInKindDonation.findUniqueOrThrow({ where: { id } })).toMatchObject({ capitalFirstFailedAt: expect.any(Date), capitalLastError: "register down" });

    registerFails = false;
    await retryStuckItem(stuck);
    expect(await stuckItems()).toEqual([]);
    expect(await runInKindQbPosting(orgId)).toMatchObject({ posted: 1 });
    expect(posted).toEqual([[["Credit", "400", 50], ["Debit", "600", 30], ["Debit", "150", 20]]]);
  });

  it("books a line no rule covers on the account finance names, and not before", async () => {
    await switchOn();
    unruled = [LATHE];
    const { id, lathe } = await acceptedGift();
    const other = await acceptedGift();
    await runInKindQbPosting(orgId);

    await expect(resolve(id, { action: "book" })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("NEEDS_ACCOUNT") });
    await expect(resolve(id, { action: "set-account", lineId: other.lathe, quickBooksAccountId: "610" })).rejects.toMatchObject({ status: 404 });
    expect(posted).toEqual([]);

    await resolve(id, { action: "set-account", lineId: lathe, quickBooksAccountId: "610" });
    expect(await resolve(id, { action: "book" })).toMatchObject({ qbState: "CREATED" });
    expect(posted).toEqual([[["Credit", "400", 50], ["Debit", "600", 30], ["Debit", "610", 20]]]);
    expect(await postingOf(other.id)).toMatchObject({ matchState: "NEEDS_ACCOUNT" });
  });

  it("is not booked by finance while the books have no closing date and posting is off", async () => {
    closeDate = null;
    const { id } = await acceptedGift();
    await db.inKindPosting.create({ data: { orgId, source: "manual", giftId: id, matchState: "UNBOOKED" } });
    await expect(resolve(id, { action: "book" })).rejects.toMatchObject({ status: 409 });
    expect(posted).toEqual([]);
    expect(await postingOf(id)).toMatchObject({ matchState: "UNBOOKED", qbCreateAttemptedAt: null });
  });

  it("cannot be resolved when it does not exist", async () => {
    await expect(resolve(999_999, { action: "skip", basis: "not_to_book", reason: "none" })).rejects.toMatchObject({ status: 404 });
  });
});

describeDb("QuickBooks already holds the gift's key", () => {
  it("two entries with the key go to finance, and a third is never created", async () => {
    await switchOn();
    const { id } = await acceptedGift();
    journals = [keyed(id, "8"), keyed(id, "9")];
    expect(await runInKindQbPosting(orgId)).toMatchObject({ posted: 0, needs_finance: 1 });
    expect(await postingOf(id)).toMatchObject({ matchState: "NEEDS_FINANCE", qbNote: expect.stringContaining("JournalEntries 8, 9 carry its key") });
    expect(posted).toEqual([]);
  });

  it("an entry another gift claims during the match is not held twice", async () => {
    await switchOn();
    const { id } = await acceptedGift();
    journals = [keyed(id, "8")];
    onJournalRead = async () => {
      onJournalRead = async () => {};
      await db.inKindBooking.create({ data: { orgId, source: "manual", giftId: id + 1, side: "journal", matchState: "MATCHED", qbEntity: "JournalEntry", qbTxnId: "8" } });
    };
    expect(await runInKindQbPosting(orgId)).toMatchObject({ posted: 0, needs_finance: 1 });
    expect(await postingOf(id)).toMatchObject({ matchState: "NEEDS_FINANCE", qbNote: expect.stringContaining("already held by another gift") });
    expect(await db.inKindBooking.findMany({ select: { giftId: true } })).toEqual([{ giftId: id + 1 }]);
    expect(posted).toEqual([]);
  });

  it("the stray sweep still notes a duplicate when its read is cut short, the alert fails and an unknown key comes first", async () => {
    await switchOn();
    const { id } = await acceptedGift();
    expect(await runInKindQbPosting(orgId)).toMatchObject({ posted: 1 });
    // A full page with no creation times is all QuickBooks can be asked for.
    const filler = Array.from({ length: 997 }, (_, i): QboJournalEntry => ({ Id: `f${i}`, TxnDate: "2026-10-20", TotalAmt: 1 }));
    journals = [...journals, keyed(id + 1, "7"), keyed(id, "8"), ...filler];
    alertFails = true;

    expect(await runInKindQbPosting(orgId)).toMatchObject({ sweep: { entries: 1000, flagged: 1, full: true } });
    expect((await postingOf(id)).qbNote).toContain("JournalEntry 8 carries this gift's key but is not linked");
  });
});

describeDb("the donor of a gift without a receipt", () => {
  it("is thanked for the item by its number when the catalog is down", async () => {
    await acceptedGift(() => void (catalogDown = true));
    expect(letters.map((l) => l.goods.map((g) => g.description))).toEqual([[formatGtinDisplay(PAPER), formatGtinDisplay(LATHE)]]);
  });

  it("has their email corrected through the route, with no address in the history", async () => {
    const { id } = await acceptedGift();
    expect(await inKind.donorEmail("manual")(call(id, { email: "right@example.org" }))).toMatchObject({ InKindDonorEmailResult: { id, source: "manual" } });
    expect(await db.manualInKindDonation.findUniqueOrThrow({ where: { id } })).toMatchObject({ donorEmail: "right@example.org" });
    const [event] = await db.workflowEvent.findMany({ where: { eventType: "IN_KIND_DONOR_EMAIL_SET" } });
    expect(event).toMatchObject({ entityType: "manual_in_kind", actorUserId: FINANCE });
    expect(event.payload).not.toContain("example.org");
    await expect(inKind.donorEmail("manual")(call(id, { email: "not an address" }))).rejects.toMatchObject({ status: 400 });
  });
});

describeDb("a receipt gift stored before its lines were", () => {
  it("takes its lines and uploader from a replay with the same total, once", async () => {
    const receiptId = "44444444-4444-4444-8444-444444444444";
    const line = { lineNumber: 1, partNumber: null, manufacturer: null, quantity: 1, isDelayed: false };
    const receipt: CompletedReceipt = {
      receiptId, orgId, submitterId: 7, vendorName: "Hardware Co", receiptNumber: null, orderNumber: null, currency: DEFAULT_CURRENCY,
      taxCents: 0, shippingCents: 0, tipCents: 0, feeCents: 0, discountCents: 0, receiptTotalCents: 2500, receiptDate: "2026-10-20",
      needsReimbursement: false, reimbursementFor: null, submittedAt: "2026-10-20T12:00:00.000Z", backfill: false, isInKind: true,
      lineItems: [{ ...line, receiptLineItemId: 1, description: "Drill", unitPriceCents: 2500, totalPriceCents: 2500 }],
    };
    await db.inKindDonation.create({ data: { orgId, receiptId, receiptTotalCents: 2500, receiptDate: "2026-10-20", moneyReceivedAt: new Date() } });
    const stored = () => db.inKindDonation.findFirstOrThrow({ where: { receiptId }, include: { lines: true } });

    await ingestInKind(receipt);
    await ingestInKind(receipt);
    expect(await stored()).toMatchObject({ uploadedByUserId: 7, replayConflictAt: null, lines: [{ description: "Drill", valueCents: 2500 }] });
  });
});
