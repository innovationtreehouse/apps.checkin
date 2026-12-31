/**
 * The in-kind accept step: a finance holder outside the uploader's or recorder's household
 * accepts, refuses or returns each gift; the Board decides only when every finance holder is
 * conflicted. Accepting sets the bucket (and, without a receipt or on a receipt line priced at $0,
 * the value); the warnings only warn.
 */
import { it, expect, beforeEach, vi } from "vitest";
import { type CompletedReceipt, DEFAULT_CURRENCY } from "@checkin/receipt-types";
import { describeDb } from "../helpers/db";
import { db } from "../../db";
import { configureBulkDonation } from "../../runtime";
import { ingestInKind, recordInKindDonor, recordInKindWithoutReceipt } from "../../inKind";
import { InKindDecisionInputSchema, type InKindDecisionInput } from "../../lib/in-kind-schemas";
import { inKindAcceptService } from "../../services/inKindAcceptService";
import type { CapitalAssetLine, CapitalCostLine, CapitalReview, InKindCapital, InKindDirectory, OwnerInfo } from "../../contract";
import { TEST_ORG_ID } from "../helpers/factories";
import { inKindCapitalService, registerCapitalLines } from "../../services/inKindCapitalService";
import { inKindService } from "../../services/inKindService";
import { retryStuckItem, stuckItems } from "../../stuckItems";
import { ServiceError } from "@checkin/component-kit";
import { z } from "zod";

const orgId = TEST_ORG_ID;
const R1 = "22222222-2222-4222-8222-222222222222";
const UPLOADER = 7;
const FINANCE = 10;
const FINANCE_IN_UPLOADER_HOUSEHOLD = 11;
const BOARD = 20;
const RECORDER = 30;
const DRILL = "0011111111116";

const BUCKETS: OwnerInfo[] = [
  { id: 1, name: "Robotics", archivedAt: null, quickBooksClassId: "C1" },
  { id: 2, name: "Shop", archivedAt: null, quickBooksClassId: "C2" },
  { id: 3, name: "No class", archivedAt: null, quickBooksClassId: null },
  { id: 4, name: "Archived", archivedAt: new Date("2026-01-01T00:00:00Z"), quickBooksClassId: "C4" },
];

let buckets: OwnerInfo[];
let finance: number[];
let largeValueCents: number;
let capital: InKindCapital | undefined;
let householdCalls = 0;
let surnameCalls = 0;
const HOUSEHOLDS: Record<number, number[]> = { [UPLOADER]: [UPLOADER, FINANCE_IN_UPLOADER_HOUSEHOLD], [RECORDER]: [RECORDER] };

function configure(
  principalId = RECORDER,
  apply: () => Promise<void> = async () => undefined,
  failureReason: (sourceKey: string) => Promise<string | null> = async () => null,
) {
  const inKind: InKindDirectory = {
    financeHolders: async () => finance,
    boardMembers: async () => [BOARD],
    householdsOf: async (ids) => {
      householdCalls++;
      return new Map(ids.map((id) => [id, HOUSEHOLDS[id] ?? [id]]));
    },
    householdsSharingSurname: async (checks) => {
      surnameCalls++;
      return checks.map(({ personId, lastName }) => personId === FINANCE && lastName === "Doe");
    },
    bucketsApprovedBy: async (personId) => (personId === 40 ? [1] : []),
    largeValueCents: async () => largeValueCents,
  };
  configureBulkDonation({
    auth: { getPrincipal: async () => ({ id: principalId, name: "tester" }) },
    org: async () => ({ id: orgId, name: "Test Org" }),
    owners: { list: async () => buckets },
    catalog: { search: async () => [], getItem: async (g) => ({ gtin13: g, name: "Drill" }) },
    inventory: { apply, failureReason },
    inKind,
    capital,
  });
}

function receipt(totalCents = 2500): CompletedReceipt {
  return {
    receiptId: R1,
    orgId,
    submitterId: UPLOADER,
    vendorName: "Hardware Co",
    receiptNumber: null,
    orderNumber: null,
    currency: DEFAULT_CURRENCY,
    taxCents: 0,
    shippingCents: 0,
    tipCents: 0, feeCents: 0,
    discountCents: 0,
    receiptTotalCents: totalCents,
    receiptDate: "2026-09-01",
    needsReimbursement: false,
    reimbursementFor: null,
    submittedAt: "2026-09-01T12:00:00.000Z",
    backfill: false,
    isInKind: true,
    lineItems: [
      { receiptLineItemId: 1, lineNumber: 1, description: "Drill", partNumber: null, manufacturer: null, quantity: 1, unitPriceCents: totalCents, totalPriceCents: totalCents, isDelayed: false },
    ],
  };
}

async function receiptGift(totalCents = 2500): Promise<number> {
  await ingestInKind(receipt(totalCents));
  await recordInKindDonor(orgId, R1, { firstName: "Jane", lastName: "Doe", companyName: null, email: "donor@example.org", noEmail: false }, 0);
  return (await db.inKindDonation.findUniqueOrThrow({ where: { orgId_receiptId: { orgId, receiptId: R1 } } })).id;
}

/** A receipt gift whose second line the receipt priced at $0. */
async function freeLineGift(receiptTotalCents = 2500): Promise<{ id: number; priced: number; free: number }> {
  const r = receipt(2500);
  const free = { ...r.lineItems[0], receiptLineItemId: 2, lineNumber: 2, description: "Free bits", unitPriceCents: 0, totalPriceCents: 0 };
  await ingestInKind({ ...r, receiptTotalCents, lineItems: [...r.lineItems, free] });
  await recordInKindDonor(orgId, R1, { firstName: "Jane", lastName: "Doe", companyName: null, email: "donor@example.org", noEmail: false }, 0);
  const { id } = await db.inKindDonation.findUniqueOrThrow({ where: { orgId_receiptId: { orgId, receiptId: R1 } } });
  const [priced, freeId] = (await db.inKindDonationLine.findMany({ where: { donationId: id }, orderBy: { lineNumber: "asc" } })).map((l) => l.id);
  return { id, priced, free: freeId };
}

async function manualGift(): Promise<{ id: number; lineIds: number[] }> {
  configure(RECORDER);
  const { id } = await recordInKindWithoutReceipt({
    donor: { firstName: "Sam", lastName: "Giver", companyName: null, email: "donor@example.org", noEmail: false },
    donationDate: "2026-10-02",
    lines: [
      { gtin13: DRILL, quantity: 1, suggestedValueCents: 4000 },
      { gtin13: DRILL, quantity: 2, description: "Spare batteries" },
    ],
  });
  const lines = await db.manualInKindDonationLine.findMany({ where: { donationId: id }, orderBy: { id: "asc" } });
  return { id, lineIds: lines.map((l) => l.id) };
}

const ACCEPT: InKindDecisionInput = { outcome: "accept", bucketId: 1, confirmOutsideDonorHousehold: true, confirmGoodsReceived: true };
const by = (actorUserId: number) => ({ actorUserId, actorUsername: `u${actorUserId}` });
const queueFor = (callerId: number) => inKindAcceptService.listQueue(orgId, callerId);

beforeEach(async () => {
  await db.workflowEvent.deleteMany({});
  await db.inKindDonation.deleteMany({});
  await db.inKindSyncMark.deleteMany({});
  await db.manualInKindDonation.deleteMany({});
  await db.inKindBooking.deleteMany({});
  await db.inKindPosting.deleteMany({});
  buckets = BUCKETS;
  finance = [FINANCE, FINANCE_IN_UPLOADER_HOUSEHOLD];
  largeValueCents = 50_000;
  capital = undefined;
  configure();
});

describeDb("who may decide", () => {
  it("an independent finance holder accepts a receipt gift at the receipt's values", async () => {
    const id = await receiptGift();
    const view = await inKindAcceptService.decide("receipt", id, ACCEPT, by(FINANCE));
    expect(view).toMatchObject({ id, source: "receipt", giftId: id, outcome: "ACCEPTED", decidedByUserId: FINANCE, budgetOwnerId: 1, totalValueCents: 2500 });
    const [item] = await queueFor(FINANCE);
    expect(item).toMatchObject({ state: "booking", waitingOn: ["booking"], budgetOwnerName: "Robotics", bucketHeld: false, outcome: "ACCEPTED" });
    const row = await db.inKindDonation.findUniqueOrThrow({ where: { id } });
    expect(row.donorHouseholdAttestedAt).not.toBeNull();
    const [event] = await db.workflowEvent.findMany({ where: { orgId, eventType: "IN_KIND_DECIDED" } });
    expect(event).toMatchObject({ entityId: R1, actorUserId: FINANCE });
    expect(event.payload).not.toMatch(/Jane|Doe/);
  });

  it("refuses a finance holder in the uploader's household, and the uploader", async () => {
    const id = await receiptGift();
    finance = [FINANCE, FINANCE_IN_UPLOADER_HOUSEHOLD, UPLOADER];
    await expect(inKindAcceptService.decide("receipt", id, ACCEPT, by(FINANCE_IN_UPLOADER_HOUSEHOLD))).rejects.toMatchObject({ status: 403 });
    await expect(inKindAcceptService.decide("receipt", id, ACCEPT, by(UPLOADER))).rejects.toMatchObject({ status: 403 });
    expect((await queueFor(FINANCE_IN_UPLOADER_HOUSEHOLD))[0]).toMatchObject({ callerConflicted: true, allFinanceConflicted: false });
  });

  it("refuses the recorder of a gift without a receipt", async () => {
    const { id, lineIds } = await manualGift();
    finance = [FINANCE, RECORDER];
    const lineValues = lineIds.map((lineId) => ({ lineId, valueCents: 100 }));
    await expect(inKindAcceptService.decide("manual", id, { ...ACCEPT, lineValues }, by(RECORDER))).rejects.toMatchObject({ status: 403 });
  });

  it("the Board decides only when every finance holder is conflicted", async () => {
    const id = await receiptGift();
    await expect(inKindAcceptService.decide("receipt", id, ACCEPT, by(BOARD))).rejects.toMatchObject({ status: 403 });
    finance = [FINANCE_IN_UPLOADER_HOUSEHOLD];
    expect((await queueFor(BOARD))[0]).toMatchObject({ allFinanceConflicted: true, callerConflicted: false });
    await expect(inKindAcceptService.decide("receipt", id, ACCEPT, by(BOARD))).resolves.toMatchObject({ decidedByUserId: BOARD });
  });

  it("refuses someone who is neither finance nor Board", async () => {
    const id = await receiptGift();
    await expect(inKindAcceptService.decide("receipt", id, ACCEPT, by(99))).rejects.toMatchObject({ status: 403 });
  });
});

describeDb("accepting", () => {
  it("assigns only a bucket with a QuickBooks Class that is not archived", async () => {
    const id = await receiptGift();
    for (const bucketId of [3, 4, 404]) {
      await expect(inKindAcceptService.decide("receipt", id, { ...ACCEPT, bucketId }, by(FINANCE))).rejects.toMatchObject({ status: 400 });
    }
    await expect(inKindAcceptService.decide("receipt", id, { outcome: "accept", confirmOutsideDonorHousehold: true, confirmGoodsReceived: true }, by(FINANCE))).rejects.toMatchObject({ status: 400 });
  });

  it("refuses to accept a gift, with a receipt or without, until the decider confirms the goods", async () => {
    const id = await receiptGift();
    const { id: manualId, lineIds } = await manualGift();
    const lineValues = lineIds.map((lineId) => ({ lineId, valueCents: 100 }));
    const unconfirmed: InKindDecisionInput = { outcome: "accept", bucketId: 1, confirmOutsideDonorHousehold: true };

    await expect(inKindAcceptService.decide("receipt", id, unconfirmed, by(FINANCE))).rejects.toMatchObject({ status: 400 });
    await expect(inKindAcceptService.decide("manual", manualId, { ...unconfirmed, lineValues }, by(FINANCE))).rejects.toMatchObject({ status: 400 });
    expect((await db.inKindDonation.findUniqueOrThrow({ where: { id } })).decisionOutcome).toBeNull();
    expect((await db.manualInKindDonation.findUniqueOrThrow({ where: { id: manualId } })).decisionOutcome).toBeNull();
    expect(await db.workflowEvent.count({ where: { orgId, eventType: "IN_KIND_DECIDED" } })).toBe(0);
  });

  it("records the goods confirmation on an accepted gift, with a receipt or without", async () => {
    const id = await receiptGift();
    const { id: manualId, lineIds } = await manualGift();
    await inKindAcceptService.decide("receipt", id, ACCEPT, by(FINANCE));
    await inKindAcceptService.decide("manual", manualId, { ...ACCEPT, lineValues: lineIds.map((lineId) => ({ lineId, valueCents: 100 })) }, by(FINANCE));
    const events = await db.workflowEvent.findMany({ where: { orgId, eventType: "IN_KIND_DECIDED" } });
    expect(events.map((e) => [e.entityType, e.actorUserId, JSON.parse(e.payload ?? "{}").goodsConfirmed]).sort()).toEqual([
      ["in_kind", FINANCE, true],
      ["manual_in_kind", FINANCE, true],
    ]);
  });

  it("refusing or returning needs no goods confirmation and records none", async () => {
    const id = await receiptGift();
    await expect(inKindAcceptService.decide("receipt", id, { outcome: "refuse", confirmOutsideDonorHousehold: true }, by(FINANCE))).resolves.toMatchObject({ outcome: "REFUSED" });
    const [event] = await db.workflowEvent.findMany({ where: { orgId, eventType: "IN_KIND_DECIDED" } });
    expect(JSON.parse(event.payload ?? "{}")).not.toHaveProperty("goodsConfirmed");
  });

  it("changing an accepted gift's bucket does not ask for the goods again", async () => {
    const id = await receiptGift();
    await inKindAcceptService.decide("receipt", id, ACCEPT, by(FINANCE));
    await expect(inKindAcceptService.decide("receipt", id, { outcome: "accept", bucketId: 2, confirmOutsideDonorHousehold: true }, by(FINANCE))).resolves.toMatchObject({ budgetOwnerId: 2 });
  });

  it("keeps a receipt gift's values: line values are refused", async () => {
    const id = await receiptGift();
    const [line] = await db.inKindDonationLine.findMany({ where: { donationId: id } });
    await expect(inKindAcceptService.decide("receipt", id, { ...ACCEPT, lineValues: [{ lineId: line.id, valueCents: 1 }] }, by(FINANCE))).rejects.toMatchObject({ status: 400 });
  });

  it("refuses to accept a receipt gift while a line it priced at $0 has no value, naming the line", async () => {
    const { id } = await freeLineGift();
    await expect(inKindAcceptService.decide("receipt", id, ACCEPT, by(FINANCE))).rejects.toMatchObject({ status: 400, message: expect.stringContaining("Line 2 (Free bits) comes to $0 on the receipt") });
    expect(await db.inKindDonation.findUniqueOrThrow({ where: { id } })).toMatchObject({ decisionOutcome: null });
  });

  it("only a line the receipt priced at $0 takes a value", async () => {
    const { id, priced, free } = await freeLineGift();
    const lineValues = [{ lineId: priced, valueCents: 100 }, { lineId: free, valueCents: 500 }];
    await expect(inKindAcceptService.decide("receipt", id, { ...ACCEPT, lineValues }, by(FINANCE))).rejects.toMatchObject({ status: 400 });
    expect((await db.inKindDonationLine.findMany({ where: { donationId: id } })).map((l) => l.financeValueCents)).toEqual([null, null]);
  });

  it("finance values a receipt's free line: the gift books at the receipt total plus that value, and the history says who set it", async () => {
    const { id, free } = await freeLineGift();
    const lineValues = [{ lineId: free, valueCents: 500 }];
    await expect(inKindAcceptService.decide("receipt", id, { ...ACCEPT, lineValues }, by(FINANCE))).resolves.toMatchObject({ totalValueCents: 3000 });
    const lines = await db.inKindDonationLine.findMany({ where: { donationId: id }, orderBy: { lineNumber: "asc" } });
    expect(lines.map((l) => [l.valueCents, l.financeValueCents])).toEqual([[2500, null], [0, 500]]);
    expect((await queueFor(FINANCE))[0].lines.map((l) => l.valueCents)).toEqual([2500, 500]);
    const [event] = await db.workflowEvent.findMany({ where: { orgId, eventType: "IN_KIND_DECIDED" } });
    expect(event).toMatchObject({ actorUserId: FINANCE });
    expect(JSON.parse(event.payload ?? "{}")).toMatchObject({ totalValueCents: 3000, lineValues });
  });

  it("a conflicted finance holder cannot value a receipt's free line", async () => {
    const { id, free } = await freeLineGift();
    await expect(inKindAcceptService.decide("receipt", id, { ...ACCEPT, lineValues: [{ lineId: free, valueCents: 500 }] }, by(FINANCE_IN_UPLOADER_HOUSEHOLD))).rejects.toMatchObject({ status: 403 });
    expect((await db.inKindDonationLine.findMany({ where: { donationId: id } })).map((l) => l.financeValueCents)).toEqual([null, null]);
  });

  it("a line a 100% coupon made free is a free line: finance values it, and the refusal names it until then", async () => {
    const { id, priced, free } = await freeLineGift(0);
    await expect(inKindAcceptService.decide("receipt", id, { ...ACCEPT, lineValues: [{ lineId: free, valueCents: 500 }] }, by(FINANCE))).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining("Line 1 (Drill) comes to $0 on the receipt"),
    });
    const lineValues = [{ lineId: priced, valueCents: 1500 }, { lineId: free, valueCents: 500 }];
    await expect(inKindAcceptService.decide("receipt", id, { ...ACCEPT, lineValues }, by(FINANCE))).resolves.toMatchObject({ totalValueCents: 2000 });
    const lines = await db.inKindDonationLine.findMany({ where: { donationId: id }, orderBy: { lineNumber: "asc" } });
    expect(lines.map((l) => [l.valueCents, l.financeValueCents])).toEqual([[2500, 1500], [0, 500]]);
  });

  it("finance sets every line's value on a gift without a receipt; ops' value stays a suggestion", async () => {
    const { id, lineIds } = await manualGift();
    expect((await queueFor(FINANCE))[0]).toMatchObject({ source: "manual", state: "decision", totalValueCents: null });
    await expect(inKindAcceptService.decide("manual", id, { ...ACCEPT, lineValues: [{ lineId: lineIds[0], valueCents: 3000 }] }, by(FINANCE))).rejects.toMatchObject({ status: 400 });

    const view = await inKindAcceptService.decide("manual", id, { ...ACCEPT, lineValues: [{ lineId: lineIds[0], valueCents: 3000 }, { lineId: lineIds[1], valueCents: 500 }] }, by(FINANCE));
    expect(view).toMatchObject({ outcome: "ACCEPTED", totalValueCents: 3500 });
    const lines = await db.manualInKindDonationLine.findMany({ where: { donationId: id }, orderBy: { id: "asc" } });
    expect(lines.map((l) => [l.valueCents, l.suggestedValueCents])).toEqual([[3000, 4000], [500, null]]);
  });

  it("refusing or returning records the outcome, sets no bucket, and leaves the queue", async () => {
    const id = await receiptGift();
    await expect(inKindAcceptService.decide("receipt", id, { outcome: "refuse", bucketId: 1, confirmOutsideDonorHousehold: true }, by(FINANCE))).rejects.toMatchObject({ status: 400 });
    const view = await inKindAcceptService.decide("receipt", id, { outcome: "return", confirmOutsideDonorHousehold: true }, by(FINANCE));
    expect(view).toMatchObject({ outcome: "RETURNED", budgetOwnerId: null });
    expect(await queueFor(FINANCE)).toEqual([]);
    await expect(inKindAcceptService.decide("receipt", id, ACCEPT, by(FINANCE))).rejects.toMatchObject({ status: 409 });
  });

  it("a gift with no donor cannot be decided", async () => {
    await ingestInKind(receipt());
    const id = (await db.inKindDonation.findFirstOrThrow({ where: { orgId } })).id;
    await expect(inKindAcceptService.decide("receipt", id, ACCEPT, by(FINANCE))).rejects.toMatchObject({ status: 409 });
    await expect(inKindAcceptService.decide("receipt", 999_999, ACCEPT, by(FINANCE))).rejects.toMatchObject({ status: 404 });
  });

  it("returning or refusing a gift whose goods already loaded leaves inventory alone", async () => {
    const returned = await manualGift();
    const refused = await manualGift();
    const loadedAt = async (id: number) => (await db.manualInKindDonation.findUniqueOrThrow({ where: { id } })).inventoryLoadedAt;
    const before = [await loadedAt(returned.id), await loadedAt(refused.id)];
    expect(before).toEqual([expect.any(Date), expect.any(Date)]);
    const apply = vi.fn(async () => undefined);
    const failureReason = vi.fn(async () => null);
    configure(RECORDER, apply, failureReason);

    await expect(inKindAcceptService.decide("manual", returned.id, { outcome: "return", confirmOutsideDonorHousehold: true }, by(FINANCE))).resolves.toMatchObject({ outcome: "RETURNED" });
    await expect(inKindAcceptService.decide("manual", refused.id, { outcome: "refuse", confirmOutsideDonorHousehold: true }, by(FINANCE))).resolves.toMatchObject({ outcome: "REFUSED" });

    expect(apply).not.toHaveBeenCalled();
    expect(failureReason).not.toHaveBeenCalled();
    expect([await loadedAt(returned.id), await loadedAt(refused.id)]).toEqual(before);
  });

  it("a receipt gift resent with different values cannot be decided until finance settles it", async () => {
    const id = await receiptGift(2500);
    await ingestInKind(receipt(9900));
    expect((await db.inKindDonation.findUniqueOrThrow({ where: { id } })).replayConflictAt).toEqual(expect.any(Date));

    await expect(inKindAcceptService.decide("receipt", id, ACCEPT, by(FINANCE))).rejects.toMatchObject({
      status: 409,
      message: "This gift's receipt was resent with different values; settle that first",
    });
    expect(await db.inKindDonation.findUniqueOrThrow({ where: { id } })).toMatchObject({ decisionOutcome: null, decidedByUserId: null, budgetOwnerId: null, donorHouseholdAttestedAt: null });
    expect(await db.workflowEvent.count({ where: { orgId, eventType: { in: ["IN_KIND_DECIDED", "IN_KIND_BUCKET_CHANGED"] } } })).toBe(0);

    await inKindService.settle(orgId, id, "replay", by(FINANCE));
    await expect(inKindAcceptService.decide("receipt", id, ACCEPT, by(FINANCE))).resolves.toMatchObject({ outcome: "ACCEPTED", totalValueCents: 2500 });
  });
});

describeDb("the bucket after acceptance", () => {
  it("re-accepting changes the bucket while nothing has booked, with an audit row of both buckets", async () => {
    const id = await receiptGift();
    await inKindAcceptService.decide("receipt", id, ACCEPT, by(FINANCE));
    await expect(inKindAcceptService.decide("receipt", id, { ...ACCEPT, bucketId: 2 }, by(FINANCE))).resolves.toMatchObject({ budgetOwnerId: 2 });
    const [event] = await db.workflowEvent.findMany({ where: { orgId, eventType: "IN_KIND_BUCKET_CHANGED" } });
    expect(JSON.parse(event.payload ?? "{}")).toEqual({ from: 1, to: 2 });
    await expect(inKindAcceptService.decide("receipt", id, { outcome: "refuse", confirmOutsideDonorHousehold: true }, by(FINANCE))).rejects.toMatchObject({ status: 409 });
  });

  it("refuses a bucket change once any booking side exists", async () => {
    const id = await receiptGift();
    await inKindAcceptService.decide("receipt", id, ACCEPT, by(FINANCE));
    await db.inKindBooking.create({ data: { orgId, source: "receipt", giftId: id, side: "revenue", matchState: "MATCHED", qbTxnId: "D-1" } });
    await expect(inKindAcceptService.decide("receipt", id, { ...ACCEPT, bucketId: 2 }, by(FINANCE))).rejects.toMatchObject({ status: 409 });
    expect((await queueFor(FINANCE))[0]).toMatchObject({ revenueBooking: "MATCHED", expenseBooking: null, state: "booking" });
  });

  it("resubmitting the current bucket changes nothing and writes no audit row, even while it is held", async () => {
    const id = await receiptGift();
    await inKindAcceptService.decide("receipt", id, ACCEPT, by(FINANCE));
    const assignedAt = (await db.inKindDonation.findUniqueOrThrow({ where: { id } })).bucketAssignedAt;
    buckets = BUCKETS.map((b) => (b.id === 1 ? { ...b, archivedAt: new Date() } : b));
    await expect(inKindAcceptService.decide("receipt", id, ACCEPT, by(FINANCE))).resolves.toMatchObject({ budgetOwnerId: 1 });
    expect(await db.workflowEvent.count({ where: { orgId, eventType: "IN_KIND_BUCKET_CHANGED" } })).toBe(0);
    expect((await db.inKindDonation.findUniqueOrThrow({ where: { id } })).bucketAssignedAt).toEqual(assignedAt);
  });

  it("a bucket archived or losing its Class later holds the gift", async () => {
    const id = await receiptGift();
    await inKindAcceptService.decide("receipt", id, ACCEPT, by(FINANCE));
    buckets = BUCKETS.map((b) => (b.id === 1 ? { ...b, quickBooksClassId: null } : b));
    expect((await queueFor(FINANCE))[0]).toMatchObject({ state: "bucket", bucketHeld: true });
  });

  it("leaves the queue once both sides are booked", async () => {
    const id = await receiptGift();
    await inKindAcceptService.decide("receipt", id, ACCEPT, by(FINANCE));
    await db.inKindBooking.createMany({
      data: [
        { orgId, source: "receipt", giftId: id, side: "revenue", matchState: "MATCHED", qbTxnId: "D-1" },
        { orgId, source: "receipt", giftId: id, side: "expense", matchState: "CREATED", qbTxnId: "P-1" },
      ],
    });
    expect(await queueFor(FINANCE)).toEqual([]);
  });
});

describeDb("warnings", () => {
  it("warns on a surname match, a large value and a replaced donor, and never blocks", async () => {
    largeValueCents = 2500;
    const id = await receiptGift(2500);
    await recordInKindDonor(orgId, R1, { firstName: "Janet", lastName: "Doe", companyName: null, email: "donor@example.org", noEmail: false }, 0);
    const [item] = await queueFor(FINANCE);
    expect(item).toMatchObject({ warnDonorSurnameMatch: true, warnDonorIsRecorder: false, warnLargeValue: true, warnDonorReplaced: true });
    expect(item).not.toHaveProperty("donorLastName");
    await expect(inKindAcceptService.decide("receipt", id, ACCEPT, by(FINANCE))).resolves.toMatchObject({ outcome: "ACCEPTED" });
    const [event] = await db.workflowEvent.findMany({ where: { orgId, eventType: "IN_KIND_DECIDED" } });
    expect(JSON.parse(event.payload ?? "{}")).toMatchObject({ warnDonorSurnameMatch: true, warnLargeValue: true, warnDonorReplaced: true });
  });

  it("reads ops' suggestion for the large-value warning before a gift without a receipt is valued", async () => {
    largeValueCents = 4000;
    await manualGift();
    expect((await queueFor(FINANCE))[0]).toMatchObject({ warnLargeValue: true });
  });

  it("warns at exactly the large-value amount and not one cent under it", async () => {
    largeValueCents = 2501;
    await receiptGift(2500);
    expect((await queueFor(FINANCE))[0]).toMatchObject({ warnLargeValue: false });
    largeValueCents = 2500;
    expect((await queueFor(FINANCE))[0]).toMatchObject({ warnLargeValue: true });
  });

  it("warns on every gift when the large-value amount is 0, as an off capital review line threshold reads", async () => {
    largeValueCents = 0;
    await receiptGift(1);
    expect((await queueFor(FINANCE))[0]).toMatchObject({ warnLargeValue: true });
  });
});

describeDb("listQueue lookups", () => {
  it("reads households and surnames once for the whole queue, not once per gift", async () => {
    await receiptGift();
    await manualGift();
    await manualGift();
    configure();
    householdCalls = 0;
    surnameCalls = 0;
    expect(await queueFor(FINANCE)).toHaveLength(3);
    expect([householdCalls, surnameCalls]).toEqual([1, 1]);
  });
});

describeDb("accepting: the total cap", () => {
  it("refuses a line value of 0", () => {
    expect(InKindDecisionInputSchema.safeParse({ ...ACCEPT, lineValues: [{ lineId: 1, valueCents: 0 }] }).success).toBe(false);
    expect(InKindDecisionInputSchema.safeParse({ ...ACCEPT, lineValues: [{ lineId: 1, valueCents: 1 }] }).success).toBe(true);
  });

  it("refuses line values whose total is over $1,000,000", () => {
    const lineValues = [1, 2].map((lineId) => ({ lineId, valueCents: 60_000_000 }));
    expect(InKindDecisionInputSchema.safeParse({ ...ACCEPT, lineValues }).success).toBe(false);
    expect(InKindDecisionInputSchema.safeParse({ ...ACCEPT, lineValues: lineValues.slice(0, 1) }).success).toBe(true);
  });
});

describeDb("listByBucket", () => {
  it("shows an approver the accepted gifts in their buckets, with no donor", async () => {
    const id = await receiptGift();
    await inKindAcceptService.decide("receipt", id, ACCEPT, by(FINANCE));
    const { id: manualId, lineIds } = await manualGift();
    await inKindAcceptService.decide("manual", manualId, { ...ACCEPT, bucketId: 2, lineValues: lineIds.map((lineId) => ({ lineId, valueCents: 100 })) }, by(FINANCE));

    const mine = await inKindAcceptService.listByBucket(orgId, 40, false);
    expect(mine).toEqual([
      { id, source: "receipt", budgetOwnerId: 1, donationDate: "2026-09-01", totalValueCents: 2500, lines: [expect.objectContaining({ description: "Drill", valueCents: 2500 })] },
    ]);
    expect(JSON.stringify(mine)).not.toMatch(/Jane|Doe|Sam|Giver/);
    expect(await inKindAcceptService.listByBucket(orgId, 41, false)).toEqual([]);
    expect((await inKindAcceptService.listByBucket(orgId, FINANCE, true)).map((g) => g.source).sort()).toEqual(["manual", "receipt"]);
  });
});

describeDb("getGift", () => {
  it("shows a receipt gift with its donor, lines, state and history, leaving old donor-read rows out", async () => {
    const id = await receiptGift();
    await inKindAcceptService.decide("receipt", id, ACCEPT, by(FINANCE));
    await db.inKindBooking.create({ data: { orgId, source: "receipt", giftId: id, side: "revenue", matchState: "MATCHED", qbTxnId: "D-9" } });

    const gift = await inKindAcceptService.getGift(orgId, "receipt", id);
    expect(gift).toMatchObject({
      id,
      source: "receipt",
      receiptId: R1,
      receiptDate: "2026-09-01",
      totalValueCents: 2500,
      donorFirstName: "Jane",
      donorLastName: "Doe",
      outcome: "ACCEPTED",
      budgetOwnerName: "Robotics",
      state: "booking",
      revenueBooking: "MATCHED",
      expenseBooking: null,
      inventorySourceKey: null,
      inventoryLoadedAt: null,
      lines: [expect.objectContaining({ description: "Drill", quantity: 1, valueCents: 2500 })],
    });
    expect(gift.events.map((e) => e.eventType)).toEqual(["IN_KIND_MONEY_RECEIVED", "IN_KIND_DONOR_RECORDED", "IN_KIND_DECIDED"]);
    expect(gift.events[2]).toMatchObject({ actorUsername: `u${FINANCE}` });

    await db.workflowEvent.create({
      data: { orgId, entityType: "in_kind", entityId: R1, eventType: "DONOR_DATA_READ", actorUserId: FINANCE, payload: JSON.stringify({ route: "GET /api/receipts" }) },
    });
    expect((await inKindAcceptService.getGift(orgId, "receipt", id)).events).toHaveLength(3);
  });

  it("shows a gift without a receipt with its recorder, suggested values and inventory source key", async () => {
    const { id } = await manualGift();
    const gift = await inKindAcceptService.getGift(orgId, "manual", id);
    expect(gift).toMatchObject({
      source: "manual",
      receiptId: null,
      donationDate: "2026-10-02",
      recordedByUsername: "tester",
      donorFirstName: "Sam",
      donorLastName: "Giver",
      totalValueCents: null,
      state: "decision",
      inventorySourceKey: `donation:${id}`,
    });
    expect(gift.inventoryLoadedAt).not.toBeNull();
    expect(gift.lines.map((l) => [l.quantity, l.suggestedValueCents])).toEqual([[1, 4000], [2, null]]);
    expect(gift.events.map((e) => e.eventType)).toEqual(["MANUAL_IN_KIND_RECORDED"]);
  });

  it("shows why the capital registration last failed, on either kind of gift, and null when it has not", async () => {
    const receiptId = await receiptGift();
    const { id: manualId } = await manualGift();
    expect(await inKindAcceptService.getGift(orgId, "receipt", receiptId)).toMatchObject({ capitalLastError: null });
    await db.inKindDonation.update({ where: { id: receiptId }, data: { capitalFirstFailedAt: new Date(), capitalLastError: "register refused line 1" } });
    await db.manualInKindDonation.update({ where: { id: manualId }, data: { capitalFirstFailedAt: new Date(), capitalLastError: "register down" } });
    expect(await inKindAcceptService.getGift(orgId, "receipt", receiptId)).toMatchObject({ capitalLastError: "register refused line 1" });
    expect(await inKindAcceptService.getGift(orgId, "manual", manualId)).toMatchObject({ capitalLastError: "register down" });
  });

  it("shows a failed inventory load as not loaded, with the reason inventory recorded", async () => {
    const asked: string[] = [];
    configure(
      RECORDER,
      async () => {
        throw new Error("inventory down");
      },
      async (sourceKey) => {
        asked.push(sourceKey);
        return "inventory down";
      },
    );
    const { id } = await recordInKindWithoutReceipt({
      donor: { firstName: "Sam", lastName: "Giver", companyName: null, email: "donor@example.org", noEmail: false },
      donationDate: "2026-10-02",
      lines: [{ gtin13: DRILL, quantity: 1 }],
    });
    expect(await inKindAcceptService.getGift(orgId, "manual", id)).toMatchObject({
      inventorySourceKey: `donation:${id}`,
      inventoryLoadedAt: null,
      inventoryLoadFailureReason: "inventory down",
    });
    expect(asked).toEqual([`donation:${id}`]);
  });

  it("still shows the gift as not loaded when the failure reason cannot be read", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    configure(
      RECORDER,
      async () => {
        throw new Error("inventory down");
      },
      async () => {
        throw new Error("inventory down");
      },
    );
    const { id } = await recordInKindWithoutReceipt({
      donor: { firstName: "Sam", lastName: "Giver", companyName: null, email: "donor@example.org", noEmail: false },
      donationDate: "2026-10-02",
      lines: [{ gtin13: DRILL, quantity: 1 }],
    });
    expect(await inKindAcceptService.getGift(orgId, "manual", id)).toMatchObject({
      donorFirstName: "Sam",
      inventoryLoadedAt: null,
      inventoryLoadFailureReason: null,
    });
    warn.mockRestore();
  });

  it("asks for no failure reason once the goods loaded", async () => {
    const { id } = await manualGift();
    const failureReason = vi.fn(async () => "stale");
    configure(RECORDER, async () => undefined, failureReason);
    expect(await inKindAcceptService.getGift(orgId, "manual", id)).toMatchObject({ inventoryLoadFailureReason: null });
    expect(failureReason).not.toHaveBeenCalled();
  });

  it("carries a stuck gift's first failure and last error, and none for a gift that never failed", async () => {
    const { id } = await manualGift();
    expect(await inKindAcceptService.getGift(orgId, "manual", id)).toMatchObject({ qbFirstFailedAt: null, qbLastError: null });
    const failedAt = new Date("2026-11-01T00:00:00.000Z");
    await db.inKindPosting.create({ data: { orgId, source: "manual", giftId: id, matchState: "NEEDS_FINANCE", qbFirstFailedAt: failedAt, qbLastError: "socket hang up" } });
    expect(await inKindAcceptService.getGift(orgId, "manual", id)).toMatchObject({ qbFirstFailedAt: failedAt, qbLastError: "socket hang up" });
  });

  it("404s a gift in another org or of the other source", async () => {
    const id = await receiptGift();
    await expect(inKindAcceptService.getGift("other-org", "receipt", id)).rejects.toMatchObject({ status: 404 });
    await expect(inKindAcceptService.getGift(orgId, "manual", id)).rejects.toMatchObject({ status: 404 });
  });
});

/** The review's contract as the expense library keeps it: every line answered, then every capital line's period. */
const REVIEW: CapitalReview = {
  designationInput: z.object({ lineItems: z.array(z.object({ lineItemId: z.number(), isCapital: z.boolean(), capitalBudgetOwnerId: z.number().nullable().optional() })) }),
  periodInput: z.object({ items: z.array(z.object({ lineItemId: z.number(), depreciationYears: z.number(), budgetOwnerId: z.number(), seededAssetNumbers: z.array(z.string()).optional() })) }),
  async designate(store, input) {
    const lines = await store.lines();
    for (const before of lines) {
      const li = input.lineItems.find((l) => l.lineItemId === before.id);
      if (!li) throw new ServiceError(400, `Missing designation for line item ${before.id}`);
      await store.save("designated", { ...before, isCapital: li.isCapital, budgetOwnerId: li.isCapital ? (li.capitalBudgetOwnerId ?? null) : null, depreciationYears: null }, before);
    }
    await store.afterStep("designated");
  },
  async setPeriod(store, input, register) {
    for (const before of (await store.lines()).filter((l) => l.isCapital)) {
      const item = input.items.find((i) => i.lineItemId === before.id);
      if (!item) throw new ServiceError(400, `Missing depreciation for capital line item ${before.id}`);
      const line = { ...before, isCapital: true, depreciationYears: item.depreciationYears, budgetOwnerId: item.budgetOwnerId };
      await store.save("period_set", line, before);
      await register(line, item);
    }
    await store.afterStep("period_set");
  },
};

describeDb("capital review", () => {
  function captureCapital(needed = true, register: (line: CapitalAssetLine) => Promise<string[]> = async (l) => [`ITFA${l.giftLineId}`]) {
    const tested: { totalCents: number; lines: CapitalCostLine[] }[] = [];
    const registered: CapitalAssetLine[] = [];
    capital = {
      reviewNeeded: async (_org, gift) => {
        tested.push(gift);
        return needed;
      },
      review: REVIEW,
      register: async (_org, line) => {
        registered.push(line);
        return register(line);
      },
    };
    configure();
    return { tested, registered };
  }

  async function twoLineGift(): Promise<{ id: number; lineIds: number[] }> {
    const r = receipt(1000);
    r.lineItems = [
      { ...r.lineItems[0], receiptLineItemId: 1, totalPriceCents: 300 },
      { ...r.lineItems[0], receiptLineItemId: 2, lineNumber: 2, description: "Saw", quantity: 2, totalPriceCents: 600 },
    ];
    await ingestInKind(r);
    await recordInKindDonor(orgId, R1, { firstName: "Jane", lastName: "Doe", companyName: null, email: "donor@example.org", noEmail: false }, 0);
    const { id } = await db.inKindDonation.findUniqueOrThrow({ where: { orgId_receiptId: { orgId, receiptId: R1 } } });
    const lines = await db.inKindDonationLine.findMany({ where: { donationId: id }, orderBy: { id: "asc" } });
    return { id, lineIds: lines.map((l) => l.id) };
  }

  const designation = (lineIds: number[], capitalIds: number[]) => ({
    lineItems: lineIds.map((lineItemId) => ({ lineItemId, isCapital: capitalIds.includes(lineItemId), ...(capitalIds.includes(lineItemId) ? { capitalBudgetOwnerId: 2 } : {}) })),
  });

  it("accepting tests the thresholds once, on the gift's total and each line as it books", async () => {
    const { tested } = captureCapital();
    const { id } = await twoLineGift();
    await inKindAcceptService.decide("receipt", id, ACCEPT, by(FINANCE));
    expect(tested).toEqual([{ totalCents: 1000, lines: [{ costCents: 333, quantity: 1 }, { costCents: 667, quantity: 2 }] }]);
    expect(await db.inKindDonation.findUniqueOrThrow({ where: { id } })).toMatchObject({ capitalReviewNeeded: true });
    expect((await queueFor(FINANCE))[0]).toMatchObject({ state: "capital", waitingOn: ["capital", "booking"] });

    await inKindAcceptService.decide("receipt", id, { ...ACCEPT, bucketId: 2 }, by(FINANCE));
    expect(tested).toHaveLength(1);
  });

  it("a gift under every threshold has no capital review and waits only on booking", async () => {
    captureCapital(false);
    const id = await receiptGift();
    await inKindAcceptService.decide("receipt", id, ACCEPT, by(FINANCE));
    expect(await db.inKindDonation.findUniqueOrThrow({ where: { id } })).toMatchObject({ capitalReviewNeeded: false });
    expect((await queueFor(FINANCE))[0]).toMatchObject({ state: "booking", waitingOn: ["booking"] });
    const [line] = await db.inKindDonationLine.findMany({ where: { donationId: id } });
    await expect(inKindCapitalService.designate("receipt", id, designation([line.id], []), by(FINANCE))).rejects.toMatchObject({ status: 409 });
  });

  it("a gift without a receipt is tested at finance's values", async () => {
    const { id, lineIds } = await manualGift();
    const { tested } = captureCapital();
    await inKindAcceptService.decide("manual", id, { ...ACCEPT, lineValues: [{ lineId: lineIds[0], valueCents: 3000 }, { lineId: lineIds[1], valueCents: 500 }] }, by(FINANCE));
    expect(tested).toEqual([{ totalCents: 3500, lines: [{ costCents: 3000, quantity: 1 }, { costCents: 500, quantity: 2 }] }]);
  });

  it("a refused gift is never tested", async () => {
    const id = await receiptGift();
    const { tested } = captureCapital();
    await inKindAcceptService.decide("receipt", id, { outcome: "refuse", confirmOutsideDonorHousehold: true }, by(FINANCE));
    expect(tested).toEqual([]);
  });

  it("a failed threshold test fails the accept, which leaves the gift undecided", async () => {
    const id = await receiptGift();
    captureCapital();
    capital!.reviewNeeded = async () => { throw new ServiceError(503, "expense down"); };
    configure();
    await expect(inKindAcceptService.decide("receipt", id, ACCEPT, by(FINANCE))).rejects.toMatchObject({ status: 503 });
    expect(await db.inKindDonation.findUniqueOrThrow({ where: { id } })).toMatchObject({ decisionOutcome: null, capitalReviewNeeded: null });
  });

  it("designate, then period, then the drain registers and stamps; the gift waits until every capital line is stamped", async () => {
    const { registered } = captureCapital();
    const { id, lineIds } = await twoLineGift();
    await inKindAcceptService.decide("receipt", id, ACCEPT, by(FINANCE));

    await expect(inKindCapitalService.setPeriod("receipt", id, { items: [] }, by(FINANCE))).rejects.toMatchObject({ status: 409 });
    const designated = await inKindCapitalService.designate("receipt", id, designation(lineIds, [lineIds[1]]), by(FINANCE));
    expect(designated.InKindDonationLine?.map((l) => [l.isCapital, l.capitalBucketId, l.capitalDecidedByUserId])).toEqual([[false, null, FINANCE], [true, 2, FINANCE]]);
    await expect(inKindCapitalService.designate("receipt", id, designation(lineIds, []), by(FINANCE))).rejects.toMatchObject({ status: 409 });
    expect((await queueFor(FINANCE))[0]).toMatchObject({ waitingOn: ["capital", "booking"] });

    const period = { items: [{ lineItemId: lineIds[1], depreciationYears: 7, budgetOwnerId: 1 }] };
    await expect(inKindCapitalService.setPeriod("receipt", id, { items: [{ ...period.items[0], seededAssetNumbers: ["ITFA001", "ITFA002"] }] }, by(FINANCE))).rejects.toMatchObject({ status: 400 });
    await inKindCapitalService.setPeriod("receipt", id, period, by(FINANCE));
    expect((await queueFor(FINANCE))[0]).toMatchObject({ state: "register", waitingOn: ["register", "booking"] });
    expect(registered).toEqual([]);

    expect(await registerCapitalLines(orgId)).toEqual({ registered: 1, failed: 0 });
    expect(registered).toEqual([{ giftSource: "receipt", giftId: id, giftLineId: lineIds[1], description: "Saw", costCents: 667, quantity: 2, acquisitionDate: "2026-09-01", depreciationYears: 7 }]);
    expect((await queueFor(FINANCE))[0]).toMatchObject({ waitingOn: ["booking"] });
    expect(await registerCapitalLines(orgId)).toEqual({ registered: 0, failed: 0 });

    const events = await db.workflowEvent.findMany({ where: { eventType: { startsWith: "IN_KIND_CAPITAL" } }, orderBy: { id: "asc" } });
    expect(events.map((e) => [e.eventType, e.actorUsername])).toEqual([
      ["IN_KIND_CAPITAL_DESIGNATED", `u${FINANCE}`],
      ["IN_KIND_CAPITAL_DESIGNATED", `u${FINANCE}`],
      ["IN_KIND_CAPITAL_PERIOD_SET", `u${FINANCE}`],
      ["IN_KIND_CAPITAL_REGISTERED", "system:in-kind-drain"],
    ]);
    const payloads = events.map((e) => JSON.parse(e.payload!) as Record<string, unknown>);
    expect(payloads.find((p) => p.lineId === lineIds[1])).toMatchObject({ isCapital: true, budgetOwnerId: 2 });
    expect(payloads[2]).toMatchObject({ lineId: lineIds[1], budgetOwnerId: 1, depreciationYears: 7 });
    expect(payloads.filter((p) => "ownerId" in p)).toEqual([]);
    expect(payloads[3]).toEqual({ lineId: lineIds[1], assetNumbers: [`ITFA${lineIds[1]}`] });
  });

  it("a failed registration is on the Problems list until a run registers the line, which clears it", async () => {
    let fail = true;
    captureCapital(true, async (l) => {
      if (fail) throw new ServiceError(503, "expense down");
      return [`ITFA${l.giftLineId}`];
    });
    const { id, lineIds } = await twoLineGift();
    await inKindAcceptService.decide("receipt", id, ACCEPT, by(FINANCE));
    await inKindCapitalService.designate("receipt", id, designation(lineIds, [lineIds[0]]), by(FINANCE));
    await inKindCapitalService.setPeriod("receipt", id, { items: [{ lineItemId: lineIds[0], depreciationYears: 5, budgetOwnerId: 1 }] }, by(FINANCE));

    const logged = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await registerCapitalLines(orgId)).toEqual({ registered: 0, failed: 1 });
    expect((await queueFor(FINANCE))[0]).toMatchObject({ waitingOn: ["register", "booking"] });
    const { capitalFirstFailedAt } = await db.inKindDonation.findUniqueOrThrow({ where: { id } });
    const item = { id: `receipt ${id}`, step: "capital asset registration" };
    expect(await stuckItems()).toEqual([{ ...item, href: `/donations/in-kind/receipt/${id}`, failedAt: capitalFirstFailedAt }]);

    expect(await registerCapitalLines(orgId)).toEqual({ registered: 0, failed: 1 });
    const again = await retryStuckItem(item).catch((e: unknown) => e);
    expect(again).toMatchObject({ status: 503 });
    expect((again as Error).message).not.toContain("expense down");
    expect(await db.inKindDonation.findUniqueOrThrow({ where: { id } })).toMatchObject({ capitalFirstFailedAt, capitalLastError: "expense down" });
    logged.mockRestore();

    fail = false;
    expect(await registerCapitalLines(orgId)).toEqual({ registered: 1, failed: 0 });
    expect(await db.inKindDonationLine.findUniqueOrThrow({ where: { id: lineIds[0] } })).toMatchObject({ registeredAt: expect.any(Date) });
    expect(await db.inKindDonation.findUniqueOrThrow({ where: { id } })).toMatchObject({ capitalFirstFailedAt: null, capitalLastError: null });
    expect(await stuckItems()).toEqual([]);
    await expect(retryStuckItem(item)).rejects.toMatchObject({ status: 404 });
  });

  it("a Problems-list retry registers a stuck gift", async () => {
    let fail = true;
    captureCapital(true, async (l) => {
      if (fail) throw new ServiceError(503, "expense down");
      return [`ITFA${l.giftLineId}`];
    });
    const { id, lineIds } = await twoLineGift();
    await inKindAcceptService.decide("receipt", id, ACCEPT, by(FINANCE));
    await inKindCapitalService.designate("receipt", id, designation(lineIds, [lineIds[1]]), by(FINANCE));
    await inKindCapitalService.setPeriod("receipt", id, { items: [{ lineItemId: lineIds[1], depreciationYears: 5, budgetOwnerId: 1 }] }, by(FINANCE));
    const logged = vi.spyOn(console, "warn").mockImplementation(() => {});
    await registerCapitalLines(orgId);
    logged.mockRestore();

    fail = false;
    await expect(retryStuckItem({ id: `receipt ${id}`, step: "capital asset registration" })).resolves.toBeUndefined();
    expect(await db.inKindDonationLine.findUniqueOrThrow({ where: { id: lineIds[1] } })).toMatchObject({ registeredAt: expect.any(Date) });
    expect(await stuckItems()).toEqual([]);
    expect((await queueFor(FINANCE))[0]).toMatchObject({ waitingOn: ["booking"] });
  });
});
