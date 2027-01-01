/**
 * The donor letter of an accepted gift of goods: owed once, on the accept that first decides the
 * gift; closed as not owed when the donor has no email; handed to the host after commit, held while
 * the EIN is unset, and stuck with Retry when the hand-over fails. Finance corrects the address.
 */
import { it, expect, beforeEach } from "vitest";
import { type CompletedReceipt, DEFAULT_CURRENCY } from "@checkin/receipt-types";
import { describeDb } from "../helpers/db";
import { db, getPrisma } from "../../db";
import { configureBulkDonation } from "../../runtime";
import { ingestInKind, recordInKindDonor, recordInKindWithoutReceipt } from "../../inKind";
import type { InKindDecisionInput } from "../../lib/in-kind-schemas";
import { inKindAcceptService } from "../../services/inKindAcceptService";
import type { DonorLetter, DonorLetterMail, InKindDirectory, InKindDonor } from "../../contract";
import { parseBenevityCsv } from "../../lib/csv-parser";
import { uploadedFileService } from "../../services/uploadedFileService";
import { makeAccountMapRule, TEST_ORG_ID } from "../helpers/factories";
import { letterKey, setDonorEmail, sweepDonorLetters } from "../../lib/donor-letters";
import { retryStuckItem, stuckItems } from "../../stuckItems";

const orgId = TEST_ORG_ID;
const R1 = "33333333-3333-4333-8333-333333333333";
const UPLOADER = 7;
const FINANCE = 10;
const RECORDER = 30;
const DRILL = "0011111111116";
const DONOR: InKindDonor = { firstName: "Jane", lastName: "Doe", companyName: "Acme", email: "jane@example.org", noEmail: false };

let posts: { letter: DonorLetter; key: string }[];
let held: boolean;
let failing: boolean;

const mail: DonorLetterMail = {
  post: async (letter, key) => {
    if (failing) throw new Error("outbox down");
    if (held) return "held";
    posts.push({ letter, key });
    return "handed_over";
  },
  held: async () => held,
  states: async (keys) => new Map(keys.map((k) => [k, "sent" as const])),
};

const inKind: InKindDirectory = {
  financeHolders: async () => [FINANCE],
  boardMembers: async () => [],
  householdsOf: async (ids) => new Map(ids.map((id) => [id, [id]])),
  householdsSharingSurname: async (checks) => checks.map(() => false),
  bucketsApprovedBy: async () => [],
  largeValueCents: async () => 50_000,
};

function configure() {
  configureBulkDonation({
    auth: { getPrincipal: async () => ({ id: RECORDER, name: "tester" }) },
    org: async () => ({ id: orgId, name: "Test Org" }),
    owners: { list: async () => [{ id: 1, name: "Robotics", archivedAt: null, quickBooksClassId: "C1" }] },
    catalog: { search: async () => [], getItem: async (g) => ({ gtin13: g, name: "Drill press" }) },
    inventory: { apply: async () => undefined, failureReason: async () => null },
    inKind,
    donorLetters: mail,
  });
}

function receipt(): CompletedReceipt {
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
    receiptTotalCents: 2500,
    receiptDate: "2026-09-01",
    needsReimbursement: false,
    reimbursementFor: null,
    submittedAt: "2026-09-01T12:00:00.000Z",
    backfill: false,
    isInKind: true,
    lineItems: [
      { receiptLineItemId: 1, lineNumber: 1, description: "Drill", partNumber: null, manufacturer: null, quantity: 2, unitPriceCents: 1250, totalPriceCents: 2500, isDelayed: false },
    ],
  };
}

async function receiptGift(donor = DONOR): Promise<number> {
  await ingestInKind(receipt());
  await recordInKindDonor(orgId, R1, donor, 0);
  return (await db.inKindDonation.findUniqueOrThrow({ where: { orgId_receiptId: { orgId, receiptId: R1 } } })).id;
}

async function manualGift(donor = DONOR): Promise<{ id: number; lineIds: number[] }> {
  const { id } = await recordInKindWithoutReceipt({ donor, donationDate: "2026-10-02", lines: [{ gtin13: DRILL, quantity: 1 }] });
  const lines = await db.manualInKindDonationLine.findMany({ where: { donationId: id }, orderBy: { id: "asc" } });
  return { id, lineIds: lines.map((l) => l.id) };
}

const ACCEPT: InKindDecisionInput = { outcome: "accept", bucketId: 1, confirmOutsideDonorHousehold: true, confirmGoodsReceived: true };
const BY = { actorUserId: FINANCE, actorUsername: "finn" };
const letters = () => db.inKindDonorLetter.findMany({ where: { orgId } });

beforeEach(async () => {
  await db.workflowEvent.deleteMany({});
  await db.inKindDonation.deleteMany({});
  await db.inKindSyncMark.deleteMany({});
  await db.manualInKindDonation.deleteMany({});
  await db.inKindDonorLetter.deleteMany({});
  posts = [];
  held = false;
  failing = false;
  configure();
});

describeDb("owing the letter", () => {
  it("a first accept owes exactly one letter and hands it over, describing the goods and no value", async () => {
    const id = await receiptGift();
    await inKindAcceptService.decide("receipt", id, ACCEPT, BY);
    expect(await letters()).toHaveLength(1);
    expect(posts).toEqual([
      {
        key: letterKey("receipt", id),
        letter: { source: "receipt", giftId: id, to: "jane@example.org", donorFirstName: "Jane", donorLastName: "Doe", donorCompanyName: "Acme", goods: [{ quantity: 2, description: "Drill" }], dateGiven: "2026-09-01" },
      },
    ]);
    expect(JSON.stringify(posts)).not.toMatch(/2500|Cents/);
    const [event] = await db.workflowEvent.findMany({ where: { orgId, eventType: "IN_KIND_DECIDED" } });
    expect(JSON.parse(event.payload ?? "{}")).toMatchObject({ letter: "owed" });
    expect((await inKindAcceptService.getGift(orgId, "receipt", id)).letterState).toBe("sent");
  });

  it("re-accepting, and a second decision, owe no more letters", async () => {
    const id = await receiptGift();
    await inKindAcceptService.decide("receipt", id, ACCEPT, BY);
    await inKindAcceptService.decide("receipt", id, ACCEPT, BY);
    await expect(inKindAcceptService.decide("receipt", id, { ...ACCEPT, outcome: "refuse", bucketId: undefined }, BY)).rejects.toMatchObject({ status: 409 });
    expect(await letters()).toHaveLength(1);
    expect(posts).toHaveLength(1);
  });

  it("a gift still waiting for a decision owes no letter, and the sweep sends none", async () => {
    await receiptGift();
    await manualGift();
    expect(await sweepDonorLetters()).toEqual({ handedOver: 0, held: 0, failed: 0 });
    expect(await letters()).toEqual([]);
    expect(posts).toEqual([]);
  });

  it.each(["refuse", "return"] as const)("%s owes no letter", async (outcome) => {
    const id = await receiptGift();
    await inKindAcceptService.decide("receipt", id, { outcome, confirmOutsideDonorHousehold: true }, BY);
    expect(await letters()).toEqual([]);
    expect(posts).toEqual([]);
  });

  it("the no-email box closes the letter as not owed and hands nothing over", async () => {
    const { id, lineIds } = await manualGift({ ...DONOR, email: null, noEmail: true });
    await inKindAcceptService.decide("manual", id, { ...ACCEPT, lineValues: lineIds.map((lineId) => ({ lineId, valueCents: 100 })) }, BY);
    const [row] = await letters();
    expect(row).toMatchObject({ source: "manual", giftId: id, notOwedReason: "donor_no_email", handedOverAt: null });
    expect(row.notOwedAt).not.toBeNull();
    expect(posts).toEqual([]);
    const [event] = await db.workflowEvent.findMany({ where: { orgId, eventType: "IN_KIND_DECIDED" } });
    expect(JSON.parse(event.payload ?? "{}")).toMatchObject({ letter: "not_owed" });
    expect((await inKindAcceptService.getGift(orgId, "manual", id)).letterState).toBe("not_owed");
  });

  it("refuses to accept a gift with neither the donor's email nor the box", async () => {
    const id = await receiptGift();
    await db.inKindDonation.update({ where: { id }, data: { donorEmail: null } });
    await expect(inKindAcceptService.decide("receipt", id, ACCEPT, BY)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("Add the donor's email") });
    expect(await letters()).toEqual([]);
  });

  it("records a pre-release receipt's donor with neither, and refuses a new manual gift with neither", async () => {
    await ingestInKind(receipt());
    await recordInKindDonor(orgId, R1, { ...DONOR, email: null }, 0);
    expect(await db.inKindDonation.findFirstOrThrow({ where: { orgId }, select: { donorEmail: true, donorNoEmail: true } })).toEqual({ donorEmail: null, donorNoEmail: false });
    await expect(recordInKindWithoutReceipt({ donor: { ...DONOR, email: null }, donationDate: "2026-10-02", lines: [{ gtin13: DRILL, quantity: 1 }] })).rejects.toThrow();
  });

  it("a receipt's later donor sync keeps a ticked box and records no address", async () => {
    await receiptGift({ ...DONOR, email: null, noEmail: true });
    await recordInKindDonor(orgId, R1, DONOR, 1);
    expect(await db.inKindDonation.findUniqueOrThrow({ where: { orgId_receiptId: { orgId, receiptId: R1 } } })).toMatchObject({ donorEmail: null, donorNoEmail: true });
  });
});

describeDb("a gift of money through the giving platform's file", () => {
  beforeEach(async () => {
    await db.disbursementEvent.deleteMany({});
    await db.disbursementHold.deleteMany({});
    await getPrisma().disbursementSnapshot.deleteMany({});
    await db.transaction.deleteMany({});
    await db.uploadedFile.deleteMany({});
    await db.accountMap.deleteMany({});
  });

  it("owes and sends no letter once its disbursement finishes", async () => {
    await makeAccountMapRule(orgId);
    const csv = Buffer.from(
      "Disbursement ID,Disbursement Date,Company Name,Transaction ID,Donation Amount,Match Amount,Cause Support Fee,Donation Method,Donation Type,Donor First Name,Donor Last Name,Donor Comment,Merchant Fee,Check Fee\n" +
        "D-1,2026-09-01,Acme Corp,T-1,100.00,50.00,0,check,standard,Jane,Doe,,0,0",
    );
    await uploadedFileService.processUpload(orgId, FINANCE, "finn", "gifts.csv", csv, parseBenevityCsv(csv), "corr-letters");
    expect(await db.disbursementEvent.count({ where: { orgId, disbursementId: "D-1" } })).toBe(1);

    expect(await sweepDonorLetters()).toEqual({ handedOver: 0, held: 0, failed: 0 });
    expect(await letters()).toEqual([]);
    expect(posts).toEqual([]);
  });
});

describeDb("handing it over", () => {
  it("holds the letter while the EIN is unset, and the sweep sends it once it is set, once", async () => {
    held = true;
    const id = await receiptGift();
    await inKindAcceptService.decide("receipt", id, ACCEPT, BY);
    expect(posts).toEqual([]);
    expect((await inKindAcceptService.getGift(orgId, "receipt", id)).letterState).toBe("waiting_for_ein");
    expect(await stuckItems()).toEqual([]);
    held = false;
    expect(await sweepDonorLetters()).toEqual({ handedOver: 1, held: 0, failed: 0 });
    expect(await sweepDonorLetters()).toEqual({ handedOver: 0, held: 0, failed: 0 });
    expect(posts).toHaveLength(1);
    expect(await db.workflowEvent.count({ where: { orgId, eventType: "IN_KIND_DONOR_LETTER_HANDED_OVER", actorUsername: "system:donor-letter-sweep" } })).toBe(1);
  });

  it("a failed hand-over is a stuck item naming the gift, never the donor, that only Retry clears", async () => {
    failing = true;
    const id = await receiptGift();
    await inKindAcceptService.decide("receipt", id, ACCEPT, BY);
    const items = await stuckItems();
    expect(items).toEqual([{ id: `receipt ${id}`, step: "donor letter", href: `/donations/in-kind/receipt/${id}`, failedAt: expect.any(Date) }]);
    expect(JSON.stringify(items)).not.toMatch(/Jane|Doe|jane@/);
    expect(await inKindAcceptService.getGift(orgId, "receipt", id)).toMatchObject({ letterState: "stuck", letterFailureReason: expect.stringContaining("outbox down") });
    failing = false;
    expect(await sweepDonorLetters()).toEqual({ handedOver: 0, held: 0, failed: 0 });
    await retryStuckItem({ id: `receipt ${id}`, step: "donor letter" });
    expect(await stuckItems()).toEqual([]);
    expect(posts).toHaveLength(1);
  });

  it("a retry that fails again answers 409 and stays stuck", async () => {
    failing = true;
    const id = await receiptGift();
    await inKindAcceptService.decide("receipt", id, ACCEPT, BY);
    await expect(retryStuckItem({ id: `receipt ${id}`, step: "donor letter" })).rejects.toMatchObject({ status: 409 });
    expect(await stuckItems()).toHaveLength(1);
  });
});

describeDb("finance's donor email", () => {
  it("corrects an address before the hand-over, and the letter goes to the corrected one", async () => {
    held = true;
    const id = await receiptGift();
    await inKindAcceptService.decide("receipt", id, ACCEPT, BY);
    expect(await setDonorEmail("receipt", id, { email: "pat@example.org" }, BY)).toEqual({ id, source: "receipt", letterState: "waiting_for_ein" });
    held = false;
    await sweepDonorLetters();
    expect(posts.map((p) => p.letter.to)).toEqual(["pat@example.org"]);
    const [event] = await db.workflowEvent.findMany({ where: { orgId, eventType: "IN_KIND_DONOR_EMAIL_SET" } });
    expect(event).toMatchObject({ actorUserId: FINANCE });
    expect(event.payload).not.toMatch(/@/);
  });

  it("refuses any address for a gift whose box is ticked", async () => {
    const { id } = await manualGift({ ...DONOR, email: null, noEmail: true });
    await expect(setDonorEmail("manual", id, { email: "pat@example.org" }, BY)).rejects.toMatchObject({ status: 409 });
    expect(await db.manualInKindDonation.findUniqueOrThrow({ where: { id } })).toMatchObject({ donorEmail: null, donorNoEmail: true });
  });

  it("refuses ticking the box on a gift that has an address", async () => {
    const { id } = await manualGift();
    await expect(setDonorEmail("manual", id, { noEmail: true }, BY)).rejects.toMatchObject({ status: 409 });
  });

  it("gives a gift recorded with neither one first entry, and the box is then final", async () => {
    const { id } = await manualGift();
    await db.manualInKindDonation.update({ where: { id }, data: { donorEmail: null } });
    await setDonorEmail("manual", id, { noEmail: true }, BY);
    await expect(setDonorEmail("manual", id, { email: "pat@example.org" }, BY)).rejects.toMatchObject({ status: 409 });
  });

  it("reopens no letter for a gift accepted before letters", async () => {
    const { id, lineIds } = await manualGift();
    await inKindAcceptService.decide("manual", id, { ...ACCEPT, lineValues: lineIds.map((lineId) => ({ lineId, valueCents: 100 })) }, BY);
    await db.inKindDonorLetter.deleteMany({});
    posts = [];
    await setDonorEmail("manual", id, { email: "pat@example.org" }, BY);
    await sweepDonorLetters();
    expect(await letters()).toEqual([]);
    expect(posts).toEqual([]);
  });
});
