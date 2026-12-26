/** A receipt in another currency: finance enters its dollar total, and everything after the library gets dollars. */
import { beforeEach, expect, it } from "vitest";
import { db } from "../../db";
import { importReceipts } from "../../services/importService";
import { orgSettingsService } from "../../services/orgSettingsService";
import { receiptService } from "../../services/receiptService";
import { describeDb, placeIn } from "../helpers/db";
import { ALICE, BOB, FINANCE, TEST_ORG_ID, actAs, actions, clearAll, configure, manualDetails, okOcr, recordingPorts, stateOf, textFile, uploadRead } from "../helpers/setup";

let ports: ReturnType<typeof recordingPorts>;
const reimbursees = {
  search: async () => [],
  byId: async (id: number) => (id === BOB.id ? { id, name: "Bob Baker", isAdult: true } : null),
  withoutAccount: async () => [],
  named: async () => [],
  addNonMemberAdult: async (name: string) => ({ id: 301, name, isAdult: true }),
};

beforeEach(async () => {
  await clearAll();
  ports = recordingPorts();
  configure({ receiptSink: ports.receiptSink, donorSink: ports.donorSink, reimbursees });
});

/** €100.00: four bolts at €20 and €20 tax. */
const euros = (over: Record<string, unknown> = {}) =>
  manualDetails({ currency: "EUR", tax: "20.00", receiptTotal: "100.00", lineItems: [{ description: "Bolt", quantity: 4, unitPrice: 20 }], ...over });
const upload = (over: Record<string, unknown> = {}, details = euros()) => uploadRead(textFile(), "text/plain", { details, ...over });
const detailOf = (id: string) => db.receiptDetail.findUniqueOrThrow({ where: { id } });
const auditOf = (id: string, action: string) => db.receiptAuditLog.findMany({ where: { receiptId: id, action } });
const approve = (id: string, body?: unknown) => {
  actAs(FINANCE);
  return receiptService.approveFinancial(id, body);
};

describeDb("a receipt in another currency", () => {
  it("waits for finance, who can't approve it without its dollar total", async () => {
    const r = await upload();
    expect(r.state).toBe("financial_review");
    actAs(FINANCE);
    expect((await receiptService.get(r.id, "finance")).financialReviewReasons).toContain("foreign_currency");
    for (const body of [undefined, {}, { usdTotal: 0 }, { usdTotal: -5 }, { usdTotal: "lots" }]) {
      await expect(approve(r.id, body)).rejects.toMatchObject({ status: 400 });
    }
    expect(await stateOf(r.id)).toBe("financial_review");
    expect(ports.calls.pushes).toHaveLength(0);
  });

  it("is sent on in dollars once finance enters them, and keeps its printed figures", async () => {
    const r = await upload();
    await approve(r.id, { usdTotal: 108.4 });
    expect(await stateOf(r.id)).toBe("receipt_finalized");
    expect(ports.calls.pushes).toEqual([
      expect.objectContaining({
        currency: "USD", receiptTotalCents: 10_840, taxCents: 2168, originalCurrency: "EUR", originalTotalCents: 10_000,
        lineItems: [expect.objectContaining({ quantity: 4, unitPriceCents: 2168, totalPriceCents: 8672 })],
        financeReview: expect.objectContaining({ reasons: expect.arrayContaining(["foreign_currency"]), decidedByPersonId: FINANCE.id, taxCents: 2168 }),
      }),
    ]);
    expect(await detailOf(r.id)).toMatchObject({ currency: "EUR", receiptTotalCents: 10_000, taxCents: 2000, usdTotalCents: 10_840 });
    expect(await auditOf(r.id, "usd_total_entered")).toEqual([
      expect.objectContaining({ userId: FINANCE.id, fieldChanged: "usdTotalCents", valueBefore: null, valueAfter: "10840" }),
    ]);
  });

  it("values a gift of goods in dollars", async () => {
    const r = await upload({ isInKind: true, donor: { self: true } });
    expect(r.state).toBe("financial_review");
    await approve(r.id, { usdTotal: 108.4 });
    expect(ports.calls.pushes[0]).toMatchObject({ isInKind: true, currency: "USD", receiptTotalCents: 10_840, lineItems: [{ totalPriceCents: 8672 }] });
  });

  it("waits for finance when imported too", async () => {
    actAs(FINANCE);
    await importReceipts([{
      importSourceId: "eur-1", qbTxnId: "77", retailer: "Acme", receiptDate: "2026-10-01", currency: "EUR",
      shippingCents: 0, taxCents: 0, discountCents: 0, receiptTotalCents: 1000,
      mimeType: "text/plain", fileBase64: Buffer.from("historical euros").toString("base64"),
      lineItems: [{ lineNumber: 1, description: "Bolt", quantity: 1, unitPriceCents: 1000, totalPriceCents: 1000, isDelayed: false }],
    }]);
    expect(await db.receiptDetail.findMany({ where: { orgId: TEST_ORG_ID } })).toEqual([expect.objectContaining({ stage: "financial_review" })]);
  });

  it("that totals 0 needs no dollar total", async () => {
    const r = await upload({}, euros({ tax: "0", discount: "80.00", receiptTotal: "0" }));
    expect(r.state).toBe("financial_review");
    await expect(approve(r.id, { usdTotal: 5 })).rejects.toMatchObject({ status: 400 });
    await approve(r.id);
    expect(ports.calls.pushes[0]).toMatchObject({ currency: "USD", receiptTotalCents: 0, discountCents: 0, originalCurrency: "EUR", originalTotalCents: 0 });
  });

  it("takes no dollars from finance whose household uploaded it", async () => {
    configure({ receiptSink: ports.receiptSink, households: { householdOf: async (ids) => (ids.includes(ALICE.id) ? [ALICE.id, FINANCE.id] : ids) } });
    const r = await upload();
    await expect(approve(r.id, { usdTotal: 108.4 })).rejects.toMatchObject({ status: 403 });
    expect((await detailOf(r.id)).usdTotalCents).toBeNull();
  });

  it("is never delivered without its dollar total", async () => {
    const r = await upload();
    await placeIn({ id: r.id }, "receipt_finalized");
    actAs(FINANCE);
    expect(await receiptService.push(r.id)).toEqual({ pushed: false });
    expect(ports.calls.pushes).toHaveLength(0);
    expect((await db.receipt.findUniqueOrThrow({ where: { id: r.id } })).pushedAt).toBeNull();
  });

  it("corrected to US dollars by its submitter needs no finance review", async () => {
    configure({ receiptSink: ports.receiptSink, ocr: okOcr({ currency: "EUR" }) });
    const r = await uploadRead(textFile(), "text/plain", {});
    expect(r.state).toBe("submitter_review");
    await receiptService.edit(r.id, "submitter", { currency: "USD" });
    await receiptService.submitterConfirm(r.id);
    expect(await stateOf(r.id)).toBe("receipt_finalized");
    expect(ports.calls.pushes[0]).toMatchObject({ currency: "USD", receiptTotalCents: 500 });
    expect(ports.calls.pushes[0]).not.toHaveProperty("originalCurrency");
  });
});

describeDb("a reimbursement in another currency", () => {
  /** Confirmed on its printed figures, then given its dollars, so it waits to be confirmed again. */
  async function dollarsEntered() {
    const r = await upload({ needsReimbursement: true });
    await receiptService.submitterConfirm(r.id);
    expect(await stateOf(r.id)).toBe("financial_review");
    await approve(r.id, { usdTotal: 108.4 });
    expect(await stateOf(r.id)).toBe("submitter_review");
    return r.id;
  }

  it("is confirmed again in dollars, then finalized with no second finance review", async () => {
    const id = await dollarsEntered();
    expect(ports.calls.pushes).toHaveLength(0);
    expect(await auditOf(id, "submitter_confirmation_voided")).toEqual([expect.objectContaining({ fieldChanged: "usdTotalCents" })]);
    actAs(ALICE);
    await receiptService.submitterConfirm(id);
    expect(await stateOf(id)).toBe("receipt_finalized");
    expect((await actions(id)).filter((a) => a === "financial_approved")).toHaveLength(1);
    expect(ports.calls.pushes[0]).toMatchObject({ receiptTotalCents: 10_840, submitterConfirmation: { confirmedByPersonId: ALICE.id } });
  });

  it("shows the person reimbursed both amounts", async () => {
    const r = await upload({ needsReimbursement: true });
    await db.receipt.update({ where: { id: r.id }, data: { reimburseePersonId: BOB.id } });
    actAs(BOB);
    await receiptService.confirmAsReimbursee(r.id, null);
    await approve(r.id, { usdTotal: 108.4 });
    actAs(BOB);
    expect(await receiptService.listConfirmations()).toEqual([
      expect.objectContaining({ id: r.id, currency: "EUR", receiptTotalCents: 10_000, usdTotalCents: 10_840 }),
    ]);
  });

  it.each<[string, (id: string) => Promise<unknown>]>([
    ["its total and tax", (id) => receiptService.edit(id, "submitter", { tax: 30, receiptTotal: 110 })],
    ["its currency", (id) => receiptService.edit(id, "submitter", { currency: "GBP" })],
    ["its lines", async (id) => {
      await receiptService.addLine(id, "submitter", { description: "Nut", quantity: 1, unitPrice: 5 });
      await receiptService.edit(id, "submitter", { receiptTotal: 105 });
    }],
  ])("changed in %s after its dollars were entered loses them, and finance enters them again", async (_what, change) => {
    const id = await dollarsEntered();
    actAs(ALICE);
    await change(id);
    expect(await detailOf(id)).toMatchObject({ usdTotalCents: null, approvedAt: null });
    expect(await auditOf(id, "usd_total_cleared")).toEqual([expect.objectContaining({ userId: ALICE.id, valueBefore: "10840" })]);
    await receiptService.submitterConfirm(id);
    expect(await stateOf(id)).toBe("financial_review");
    await expect(approve(id)).rejects.toMatchObject({ status: 400 });
  });

  it("corrected to US dollars after its dollars were entered is sent with its printed figures", async () => {
    const id = await dollarsEntered();
    actAs(ALICE);
    await receiptService.edit(id, "submitter", { currency: "USD" });
    expect((await detailOf(id)).usdTotalCents).toBeNull();
    await receiptService.submitterConfirm(id);
    expect(ports.calls.pushes[0]).toMatchObject({ currency: "USD", receiptTotalCents: 10_000, taxCents: 2000 });
  });
});

describeDb("a receipt in US dollars", () => {
  it("takes no dollar total, and is sent with no original amount", async () => {
    actAs(FINANCE);
    await orgSettingsService.update({ taxExempt: true });
    actAs(ALICE);
    const r = await upload({}, euros({ currency: "USD" }));
    await expect(approve(r.id, { usdTotal: 100 })).rejects.toMatchObject({ status: 400 });
    await approve(r.id);
    const [push] = ports.calls.pushes;
    expect(push).toMatchObject({ currency: "USD", receiptTotalCents: 10_000, taxCents: 2000 });
    expect(push).not.toHaveProperty("originalCurrency");
    expect(push).not.toHaveProperty("originalTotalCents");
    expect(await auditOf(r.id, "usd_total_entered")).toEqual([]);
  });
});
