/**
 * The in-kind route factories: each reads the id and body, takes the actor from the host principal,
 * and answers a service refusal with its HTTP status.
 */
import { it, expect, beforeEach } from "vitest";
import { z } from "zod";
import { type CompletedReceipt, DEFAULT_CURRENCY } from "@checkin/receipt-types";
import { describeDb } from "../helpers/db";
import { db } from "../../db";
import { configureBulkDonation } from "../../runtime";
import { ingestInKind, recordInKindDonor } from "../../inKind";
import type { CapitalDesignation, CapitalPeriods, InKindCapital, InKindDirectory, OwnerInfo } from "../../contract";
import { inKind } from "../../routes";
import { TEST_ORG_ID } from "../helpers/factories";

const orgId = TEST_ORG_ID;
const R1 = "33333333-3333-4333-8333-333333333333";
const R2 = "44444444-4444-4444-8444-444444444444";
const UPLOADER = 7;
const FINANCE = 10;
const RECORDER = 30;
const APPROVER = 40;
const DRILL = "0011111111116";

const BUCKETS: OwnerInfo[] = [
  { id: 1, name: "Robotics", archivedAt: null, quickBooksClassId: "C1" },
  { id: 2, name: "Shop", archivedAt: null, quickBooksClassId: "C2" },
];

let principalId: number;
let capital: InKindCapital | undefined;

function configure() {
  const directory: InKindDirectory = {
    financeHolders: async () => [FINANCE],
    boardMembers: async () => [],
    householdsOf: async (ids) => new Map(ids.map((id) => [id, [id]])),
    householdsSharingSurname: async (checks) => checks.map(() => false),
    bucketsApprovedBy: async (personId) => (personId === APPROVER ? [2] : []),
    largeValueCents: async () => 50_000,
  };
  configureBulkDonation({
    auth: { getPrincipal: async () => ({ id: principalId, name: `u${principalId}` }) },
    org: async () => ({ id: orgId, name: "Test Org" }),
    owners: { list: async () => BUCKETS },
    catalog: { search: async () => [], getItem: async (g) => (g === DRILL ? { gtin13: g, name: "Drill" } : null) },
    inventory: { apply: async () => undefined, failureReason: async () => null },
    inKind: directory,
    capital,
  });
}

const as = (id: number) => {
  principalId = id;
};

function post(body: unknown): Request {
  return new Request("http://test/api/donations/in-kind", {
    method: "POST",
    headers: { "content-type": "application/json", "x-correlation-id": "corr-ik-1" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const get = (query = "") => new Request(`http://test/api/donations/in-kind${query}`);

function receipt(receiptId: string): CompletedReceipt {
  return {
    receiptId,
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
    receiptTotalCents: 2500,
    receiptDate: "2026-09-01",
    needsReimbursement: false,
    reimbursementFor: null,
    submittedAt: "2026-09-01T12:00:00.000Z",
    backfill: false,
    isInKind: true,
    lineItems: [
      { receiptLineItemId: 1, lineNumber: 1, description: "Drill", partNumber: null, manufacturer: null, quantity: 1, unitPriceCents: 2500, totalPriceCents: 2500, isDelayed: false },
    ],
  };
}

async function receiptGift(receiptId = R1): Promise<number> {
  await ingestInKind(receipt(receiptId));
  await recordInKindDonor(orgId, receiptId, { firstName: "Jane", lastName: "Doe", companyName: null, email: "donor@example.org", noEmail: false }, 0);
  return (await db.inKindDonation.findUniqueOrThrow({ where: { orgId_receiptId: { orgId, receiptId } } })).id;
}

const ACCEPT = { outcome: "accept", bucketId: 1, confirmOutsideDonorHousehold: true, confirmGoodsReceived: true };
const MANUAL = {
  donor: { firstName: "Sam", lastName: "Giver", companyName: null, email: "donor@example.org", noEmail: false },
  donationDate: "2026-10-02",
  lines: [{ gtin13: DRILL, quantity: 1, suggestedValueCents: 4000 }],
};
const allowDonor = async () => undefined;

beforeEach(async () => {
  await db.workflowEvent.deleteMany({});
  await db.inKindDonation.deleteMany({});
  await db.inKindSyncMark.deleteMany({});
  await db.manualInKindDonation.deleteMany({});
  capital = undefined;
  as(FINANCE);
  configure();
});

describeDb("decide", () => {
  it("accepts as the principal, whatever the body says, and audits under the caller's correlation id", async () => {
    const id = await receiptGift();
    const out = await inKind.decide("receipt")({ req: post({ ...ACCEPT, actorUserId: 999 }), params: { id: String(id) } });
    expect(out.InKindDecisionView).toMatchObject({ id, outcome: "ACCEPTED", decidedByUserId: FINANCE, budgetOwnerId: 1 });
    const [event] = await db.workflowEvent.findMany({ where: { orgId, eventType: "IN_KIND_DECIDED" } });
    expect(event).toMatchObject({ actorUserId: FINANCE, correlationId: "corr-ik-1" });
  });

  it("refuses a caller who is not a finance holder with 403 and records nothing", async () => {
    const id = await receiptGift();
    as(UPLOADER);
    await expect(inKind.decide("receipt")({ req: post(ACCEPT), params: { id: String(id) } })).rejects.toMatchObject({ status: 403 });
    expect((await db.inKindDonation.findUniqueOrThrow({ where: { id } })).decisionOutcome).toBeNull();
  });

  it("refuses a malformed id, a body without the household attestation, and broken JSON with 400", async () => {
    const id = await receiptGift();
    await expect(inKind.decide("receipt")({ req: post(ACCEPT), params: { id: "abc" } })).rejects.toMatchObject({ status: 400 });
    const { confirmOutsideDonorHousehold: _dropped, ...unattested } = ACCEPT;
    await expect(inKind.decide("receipt")({ req: post(unattested), params: { id: String(id) } })).rejects.toMatchObject({ status: 400 });
    await expect(inKind.decide("receipt")({ req: post("{not json"), params: { id: String(id) } })).rejects.toMatchObject({ status: 400 });
    expect((await db.inKindDonation.findUniqueOrThrow({ where: { id } })).decisionOutcome).toBeNull();
  });

  it("answers an unknown gift with 404", async () => {
    await expect(inKind.decide("receipt")({ req: post(ACCEPT), params: { id: "424242" } })).rejects.toMatchObject({ status: 404 });
  });

  it("answers a second decision on a decided gift with 409", async () => {
    const id = await receiptGift();
    await inKind.decide("receipt")({ req: post(ACCEPT), params: { id: String(id) } });
    await expect(inKind.decide("receipt")({ req: post({ outcome: "refuse", confirmOutsideDonorHousehold: true }), params: { id: String(id) } })).rejects.toMatchObject({ status: 409 });
  });
});

describeDb("queue and gift page", () => {
  it("lists the queue for the principal, marking a conflicted caller", async () => {
    await receiptGift();
    const own = await inKind.listQueue({ req: get(), params: {} });
    expect(own.InKindQueueItemView).toEqual([expect.objectContaining({ source: "receipt", callerConflicted: false })]);
    as(UPLOADER);
    const uploader = await inKind.listQueue({ req: get(), params: {} });
    expect(uploader.InKindQueueItemView).toEqual([expect.objectContaining({ callerConflicted: true })]);
  });

  it("returns one gift, and 404 for a gift of the other source", async () => {
    const id = await receiptGift();
    const out = await inKind.getGift("receipt")({ req: get(), params: { id: String(id) } });
    expect(out.InKindGiftDetailView).toMatchObject({ id, source: "receipt" });
    await expect(inKind.getGift("manual")({ req: get(), params: { id: String(id) } })).rejects.toMatchObject({ status: 404 });
  });
});

describeDb("listByBucket", () => {
  it("shows every accepted gift to a see-all caller, and only an approver's own buckets otherwise", async () => {
    const robotics = await receiptGift(R1);
    const shop = await receiptGift(R2);
    await inKind.decide("receipt")({ req: post(ACCEPT), params: { id: String(robotics) } });
    await inKind.decide("receipt")({ req: post({ ...ACCEPT, bucketId: 2 }), params: { id: String(shop) } });

    const all = (await inKind.listByBucket(true)({ req: get(), params: {} })).InKindBucketGiftView as { id: number; budgetOwnerId: number }[];
    expect(all.map((g) => [g.id, g.budgetOwnerId])).toEqual([[robotics, 1], [shop, 2]]);
    as(APPROVER);
    expect((await inKind.listByBucket(false)({ req: get(), params: {} })).InKindBucketGiftView).toEqual([
      expect.objectContaining({ id: shop, budgetOwnerId: 2, totalValueCents: 2500 }),
    ]);
    as(FINANCE);
    expect((await inKind.listByBucket(false)({ req: get(), params: {} })).InKindBucketGiftView).toEqual([]);
  });
});

describeDb("gifts recorded without a receipt", () => {
  it("records as the principal after the donor check passes", async () => {
    as(RECORDER);
    const out = await inKind.recordManual(allowDonor)({ req: post(MANUAL), params: {} });
    const { id } = out.ManualInKindRecordResult as { id: number };
    expect(await db.manualInKindDonation.findUniqueOrThrow({ where: { id } })).toMatchObject({ recordedByUserId: RECORDER, donorLastName: "Giver" });
  });

  it("writes nothing when the host's donor check refuses", async () => {
    const refuse = async () => {
      throw Object.assign(new Error("donor refused"), { status: 403 });
    };
    await expect(inKind.recordManual(refuse)({ req: post(MANUAL), params: {} })).rejects.toThrow("donor refused");
    expect(await db.manualInKindDonation.count()).toBe(0);
  });

  it("refuses a body without lines with 400 before the donor check runs", async () => {
    let checked = false;
    const check = async () => {
      checked = true;
    };
    await expect(inKind.recordManual(check)({ req: post({ ...MANUAL, lines: "none" }), params: {} })).rejects.toMatchObject({ status: 400 });
    expect(checked).toBe(false);
  });

  it("answers an unknown catalog item with 400", async () => {
    const unknown = { ...MANUAL, lines: [{ gtin13: "0099999999995", quantity: 1 }] };
    await expect(inKind.recordManual(allowDonor)({ req: post(unknown), params: {} })).rejects.toMatchObject({ status: 400 });
    expect(await db.manualInKindDonation.count()).toBe(0);
  });

  it("lists donor names only when the host asks for them", async () => {
    await inKind.recordManual(allowDonor)({ req: post(MANUAL), params: {} });
    const [bare] = (await inKind.listManual(false)({ req: get(), params: {} })).ManualInKindDonation as Record<string, unknown>[];
    expect(bare).not.toHaveProperty("donorLastName");
    const [named] = (await inKind.listManual(true)({ req: get(), params: {} })).ManualInKindDonation as Record<string, unknown>[];
    expect(named).toMatchObject({ donorLastName: "Giver" });
  });

  it("answers loading an unknown donation's goods with 404", async () => {
    await expect(inKind.loadInventory({ req: post({}), params: { id: "424242" } })).rejects.toMatchObject({ status: 404 });
  });
});

describeDb("settle and QuickBooks resolve", () => {
  it("settles only a replay conflict, and answers a gift without one with 409", async () => {
    const id = await receiptGift();
    await expect(inKind.settleReceipt({ req: post({ kind: "other" }), params: { id: String(id) } })).rejects.toMatchObject({ status: 400 });
    await expect(inKind.settleReceipt({ req: post({ kind: "replay" }), params: { id: String(id) } })).rejects.toMatchObject({ status: 409 });
  });

  it("refuses a skip without a reason or a basis with 400, and an unknown gift with 404", async () => {
    const id = await receiptGift();
    await expect(inKind.qbResolve("receipt")({ req: post({ action: "skip", basis: "booked_by_hand", reason: " " }), params: { id: String(id) } })).rejects.toMatchObject({ status: 400 });
    await expect(inKind.qbResolve("receipt")({ req: post({ action: "skip", reason: "Booked by hand" }), params: { id: String(id) } })).rejects.toMatchObject({ status: 400 });
    await expect(inKind.qbResolve("receipt")({ req: post({ action: "skip", basis: "booked_by_hand", reason: "Booked by hand" }), params: { id: "424242" } })).rejects.toMatchObject({ status: 404 });
  });
});

describeDb("capital review routes", () => {
  it("refuses every body while no capital review is bound", async () => {
    const id = await receiptGift();
    await expect(inKind.capitalReview("receipt")({ req: post({}), params: { id: String(id) } })).rejects.toMatchObject({ status: 400 });
    await expect(inKind.setDepreciationCycle("receipt")({ req: post({}), params: { id: String(id) } })).rejects.toMatchObject({ status: 400 });
  });

  it("validates against the bound review's schemas, and answers a gift with no review waiting with 409", async () => {
    const designationInput: z.ZodType<CapitalDesignation> = z.object({ lineItems: z.array(z.object({ lineItemId: z.number(), isCapital: z.boolean() })) });
    const periodInput: z.ZodType<CapitalPeriods> = z.object({ items: z.array(z.object({ lineItemId: z.number(), depreciationYears: z.number(), budgetOwnerId: z.number() })) });
    const notCalled = async () => {
      throw new Error("not reached");
    };
    capital = {
      reviewNeeded: async () => false,
      review: { designationInput, periodInput, designate: notCalled, setPeriod: notCalled },
      register: notCalled,
    };
    configure();
    const id = await receiptGift();
    await expect(inKind.capitalReview("receipt")({ req: post({ lineItems: "x" }), params: { id: String(id) } })).rejects.toMatchObject({ status: 400 });
    await expect(inKind.capitalReview("receipt")({ req: post({ lineItems: [] }), params: { id: "424242" } })).rejects.toMatchObject({ status: 404 });
    await expect(inKind.capitalReview("receipt")({ req: post({ lineItems: [] }), params: { id: String(id) } })).rejects.toMatchObject({ status: 409 });
    await expect(inKind.setDepreciationCycle("receipt")({ req: post({ items: [] }), params: { id: String(id) } })).rejects.toMatchObject({ status: 409 });
  });
});
