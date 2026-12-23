/** A signed note in lieu of a lost receipt: how it is filed, who signs it, and what clears the signature. */
import { beforeEach, expect, it } from "vitest";
import { db } from "../../db";
import type { AwaitedConfirmation, ReceiptPrincipal, ReceiptReimbursees } from "../../contract";
import { sha256Hex } from "../../lib/fileStorage";
import { noteText } from "../../lib/note";
import { receiptRepo } from "../../repositories/receipt";
import { receipts as routes } from "../../routes";
import { receiptService } from "../../services/receiptService";
import { describeDb, placeIn } from "../helpers/db";
import { ALICE, BOB, FINANCE, TEST_ORG_ID, actAs, clearAll, configure, manualDetails, recordingPorts, stateOf, textFile, uploadRead } from "../helpers/setup";

const NO_ACCOUNT = { id: 300, name: "Nora Noaccount" };
const NORA: ReceiptPrincipal = { ...NO_ACCOUNT, firstName: "Nora", lastName: "Noaccount", isAdult: true };
const BOARD: ReceiptPrincipal = { id: 500, name: "bea", firstName: "Bea", lastName: "Board", isAdult: true, isBoardMember: true };
const LOST = "Lost on the way home";
const NOTE = { noteReason: LOST, notePaymentType: "cash" };

let ports: ReturnType<typeof recordingPorts>;
let awaiting: AwaitedConfirmation[];
const reimbursees: ReceiptReimbursees = {
  search: async () => [],
  byId: async (id) => (id === NO_ACCOUNT.id ? { ...NO_ACCOUNT, isAdult: true } : id === BOB.id ? { id, name: "Bob Baker", isAdult: true } : null),
  withoutAccount: async (ids) => ids.filter((id) => id === NO_ACCOUNT.id),
  named: async () => [],
  addNonMemberAdult: async (name) => ({ id: 301, name, isAdult: true }),
};

beforeEach(async () => {
  await clearAll();
  ports = recordingPorts();
  awaiting = [];
  configure({
    receiptSink: ports.receiptSink,
    donorSink: ports.donorSink,
    reimbursees,
    submitterConfirmations: {
      awaiting: async () => awaiting,
      awaitingFor: async (ids) => awaiting.filter((a) => ids.includes(a.reimburseePersonId)),
      confirm: async () => true,
      confirmable: async (ids) => ids,
    },
  });
});

const detailOf = (id: string) => db.receiptDetail.findUniqueOrThrow({ where: { id } });
const voids = (id: string) => db.receiptAuditLog.findMany({ where: { receiptId: id, action: "submitter_confirmation_voided" } });
const signatures = (id: string) => db.receiptAuditLog.findMany({ where: { receiptId: id, action: "submitter_review_confirmed" } });

/** The note as it stands, as `signer` reads it. */
async function textFor(id: string, signer: ReceiptPrincipal): Promise<string> {
  const row = await receiptRepo.find(id, TEST_ORG_ID);
  return noteText(row!, await receiptRepo.listLineItems(id), signer.name!);
}

/** Alice files a card-charge note. */
const cardNote = () => receiptService.upload(null, "", { details: manualDetails(), noteReason: LOST });
/** Alice files a note reimbursing `personId`. */
const owedNote = (personId: number = ALICE.id) =>
  receiptService.upload(null, "", { details: manualDetails(), needsReimbursement: true, reimburseePersonId: personId, ...NOTE });
const signOwn = async (id: string) => receiptService.submitterConfirm(id, await textFor(id, ALICE));

/** A note Alice signed with a total its lines don't match, so it waits, editable, in validation_failed. */
async function signedAndOpen(file: () => ReturnType<typeof cardNote>) {
  const { id } = await file();
  await receiptService.edit(id, "submitter", { receiptTotal: 25 });
  await signOwn(id);
  expect(await stateOf(id)).toBe("validation_failed");
  expect((await detailOf(id)).reviewedAt).not.toBeNull();
  const [line] = await receiptRepo.listLineItems(id);
  return { id, lineId: line.id };
}

describeDb("filing a note", () => {
  it("keeps a card-charge note with no file, the organization's card as its payment, and a hash no other receipt has", async () => {
    const first = await cardNote();
    const second = await receiptService.upload(null, "", { details: manualDetails({ retailer: "Other Store" }), noteReason: LOST });
    expect(await db.receipt.findUniqueOrThrow({ where: { id: first.id } })).toMatchObject({ fileKey: null, fileSize: null, fileHash: sha256Hex(Buffer.from(first.id)) });
    expect(await detailOf(first.id)).toMatchObject({ noteReason: LOST, notePaymentType: "org_card" });
    expect(await stateOf(second.id)).toBe("submitter_review");
  });

  it("refuses a file and a note together, and neither", async () => {
    await expect(receiptService.upload(textFile(), "text/plain", { details: manualDetails(), noteReason: LOST })).rejects.toMatchObject({ status: 400 });
    await expect(receiptService.upload(null, "", { details: manualDetails() })).rejects.toMatchObject({ status: 400 });
    expect(await db.receipt.count()).toBe(0);
  });

  it("refuses a payment type that doesn't fit who paid", async () => {
    const owed = { details: manualDetails(), needsReimbursement: true, noteReason: LOST };
    await expect(receiptService.upload(null, "", owed)).rejects.toMatchObject({ status: 400 });
    await expect(receiptService.upload(null, "", { ...owed, notePaymentType: "org_card" })).rejects.toMatchObject({ status: 400 });
    await expect(receiptService.upload(null, "", { details: manualDetails(), ...NOTE })).rejects.toMatchObject({ status: 400 });
  });

  it("the upload route files a note sent with no file, and refuses one sent with a file", async () => {
    const send = (file?: File) => {
      const body = new FormData();
      if (file) body.set("file", file);
      body.set("data", JSON.stringify({ details: manualDetails(), noteReason: LOST }));
      const req = new Request("https://app.example.org/api/receipts/upload", { method: "POST", body });
      return routes.upload(async () => {})({ req, params: {}, access: "submitter" as const, financeActorId: null, submitterActorId: ALICE.id });
    };
    await expect(send(new File([new Uint8Array(textFile())], "r.txt", { type: "text/plain" }))).rejects.toMatchObject({ status: 400 });
    expect(await db.receipt.count()).toBe(0);
    await send();
    const [{ id }] = await db.receipt.findMany();
    expect(await stateOf(id)).toBe("submitter_review");
    expect(await detailOf(id)).toMatchObject({ noteReason: LOST, notePaymentType: "org_card" });
  });

  it("the database refuses a reason with no payment type, and a payment type with no reason", async () => {
    const r = await uploadRead(textFile(), "text/plain", { details: manualDetails() });
    await expect(db.$executeRaw`UPDATE receipt_details SET note_reason = 'lost' WHERE id = ${r.id}`).rejects.toThrow(/receipt_details_note_check|check constraint/);
    await expect(db.$executeRaw`UPDATE receipt_details SET note_payment_type = 'cash' WHERE id = ${r.id}`).rejects.toThrow(/receipt_details_note_check|check constraint/);
  });

  it("cannot become a gift, and has no file to open", async () => {
    const { id } = await cardNote();
    await expect(receiptService.setInKind(id, { isInKind: true, donor: { self: true } })).rejects.toMatchObject({ status: 400 });
    await expect(receiptService.getFile(id, "submitter")).rejects.toMatchObject({ status: 404 });
  });

  it("an ordinary receipt takes no reason or payment type", async () => {
    const r = await uploadRead(textFile(), "text/plain", { details: manualDetails(), needsReimbursement: true });
    await expect(receiptService.edit(r.id, "submitter", { noteReason: LOST })).rejects.toMatchObject({ status: 400 });
    await expect(receiptService.setReimbursement(r.id, { needsReimbursement: true, notePaymentType: "cash" })).rejects.toMatchObject({ status: 400 });
    await receiptService.submitterConfirm(r.id);
    expect(ports.calls.pushes[0].noteInLieuReason).toBeUndefined();
  });
});

describeDb("signing a note", () => {
  it("an unsigned card-charge note doesn't finalize; signed, it does and hands its reason on", async () => {
    const { id, state } = await cardNote();
    expect(state).toBe("submitter_review");
    expect(ports.calls.pushes).toHaveLength(0);
    const text = await textFor(id, ALICE);
    await receiptService.submitterConfirm(id, text);
    expect(await stateOf(id)).toBe("receipt_finalized");
    expect(await detailOf(id)).toMatchObject({ reviewedByUserId: ALICE.id, reviewedAt: expect.any(Date) });
    expect(await signatures(id)).toEqual([expect.objectContaining({ userId: ALICE.id, valueAfter: text })]);
    expect(ports.calls.pushes).toEqual([expect.objectContaining({ noteInLieuReason: LOST })]);
    expect(ports.calls.pushes[0].submitterConfirmation).toBeUndefined();
  });

  it("refuses text that isn't the note as it stands: none, or a version edited since", async () => {
    const { id } = await cardNote();
    await expect(receiptService.submitterConfirm(id)).rejects.toMatchObject({ status: 409 });
    const read = await textFor(id, ALICE);
    actAs(FINANCE);
    await receiptService.edit(id, "finance", { retailer: "Other Store" });
    actAs(ALICE);
    await expect(receiptService.submitterConfirm(id, read)).rejects.toMatchObject({ status: 409 });
    expect(await stateOf(id)).toBe("submitter_review");
    expect(await signatures(id)).toEqual([]);
  });

  it("the person reimbursed signs a note someone else typed; the uploader can't", async () => {
    const { id } = await owedNote(BOB.id);
    await expect(signOwn(id)).rejects.toMatchObject({ status: 403 });
    actAs(BOB);
    expect(await receiptService.listConfirmations()).toEqual([expect.objectContaining({ id, noteReason: LOST, notePaymentType: "cash" })]);
    await receiptService.confirmAsReimbursee(id, null, await textFor(id, BOB));
    expect(ports.calls.pushes[0]).toMatchObject({ noteInLieuReason: LOST, submitterConfirmation: { confirmedByPersonId: BOB.id } });
  });

  it("a Board member can't sign for a purchaser with no account, nor is offered it; the purchaser signs once they sign in", async () => {
    const { id } = await owedNote(NO_ACCOUNT.id);
    actAs(BOARD);
    expect(await receiptService.listConfirmations()).toEqual([]);
    expect(await receiptService.countToConfirm(BOARD.id, true)).toBe(0);
    for (const signer of [BOARD, NORA]) {
      await expect(receiptService.confirmAsReimbursee(id, "no account", await textFor(id, signer))).rejects.toMatchObject({ status: 403 });
    }
    expect(await stateOf(id)).toBe("submitter_review");
    expect((await detailOf(id)).reviewedAt).toBeNull();
    actAs(NORA);
    await receiptService.confirmAsReimbursee(id, null, await textFor(id, NORA));
    expect(await stateOf(id)).toBe("receipt_finalized");
  });

  it("once the expense exists, only the purchaser confirms it again, on the text they read", async () => {
    const { id } = await owedNote(NO_ACCOUNT.id);
    actAs(NORA);
    await receiptService.confirmAsReimbursee(id, null, await textFor(id, NORA));
    awaiting = [{ receiptId: id, reimburseePersonId: NO_ACCOUNT.id, changedFields: ["reimbursee"] }];
    actAs(BOARD);
    expect(await receiptService.listConfirmations()).toEqual([]);
    await expect(receiptService.confirmAsReimbursee(id, "no account")).rejects.toMatchObject({ status: 403 });
    actAs(NORA);
    await expect(receiptService.confirmAsReimbursee(id, null)).rejects.toMatchObject({ status: 409 });
    const text = await textFor(id, NORA);
    await receiptService.confirmAsReimbursee(id, null, text);
    expect(await db.receiptAuditLog.findMany({ where: { receiptId: id, action: "submitter_reconfirmed" } })).toEqual([
      expect.objectContaining({ userId: NORA.id, valueAfter: text }),
    ]);
  });
});

describeDb("a change after signing clears the signature", () => {
  type Change = (id: string, lineId: number, access: "submitter" | "finance") => Promise<unknown>;
  const edit = (updates: Record<string, unknown>): Change => (id, _line, access) => receiptService.edit(id, access, updates);
  const CHANGES: [string, Change][] = [
    ["retailer", edit({ retailer: "Other Store" })],
    ["receiptDate", edit({ receiptDate: "2026-01-02" })],
    ["currency", edit({ currency: "CAD" })],
    ["shippingCents", edit({ shipping: 1 })],
    ["taxCents", edit({ tax: 1 })],
    ["tipCents", edit({ tip: 1 })],
    ["feeCents", edit({ fee: 1 })],
    ["discountCents", edit({ discount: 1 })],
    ["receiptTotalCents", edit({ receiptTotal: 20 })],
    ["noteReason", edit({ noteReason: "Paid cash at a yard sale" })],
    ["lineItems", (id, _line, access) => receiptService.addLine(id, access, { description: "Washer", quantity: 1, unitPrice: 5 })],
    ["lineItems", (id, lineId, access) => receiptService.editLine(id, access, lineId, { description: "Hinge" })],
    ["lineItems", (id, lineId, access) => receiptService.deleteLine(id, access, lineId)],
  ];
  const WITH_PAYMENT: [string, Change][] = [...CHANGES, ["notePaymentType", edit({ notePaymentType: "check" })]];

  it.each(CHANGES)("%s, by the purchaser on their own card-charge note", async (field, change) => {
    const { id, lineId } = await signedAndOpen(cardNote);
    await change(id, lineId, "submitter");
    expect(await detailOf(id)).toMatchObject({ reviewedAt: null, reviewedByUserId: null });
    expect(await voids(id)).toEqual([expect.objectContaining({ userId: ALICE.id, fieldChanged: field })]);
  });

  it.each(WITH_PAYMENT)("%s, by finance on a reimbursement", async (field, change) => {
    const { id, lineId } = await signedAndOpen(owedNote);
    actAs(FINANCE);
    await change(id, lineId, "finance");
    expect((await detailOf(id)).reviewedAt).toBeNull();
    expect(await voids(id)).toEqual([expect.objectContaining({ userId: FINANCE.id, fieldChanged: field })]);
  });

  it("who is reimbursed, with how it was paid", async () => {
    const { id } = await signedAndOpen(owedNote);
    await placeIn({ id }, "submitter_review");
    await receiptService.setReimbursement(id, { needsReimbursement: false });
    expect(await detailOf(id)).toMatchObject({ reviewedAt: null, notePaymentType: "org_card" });
    expect(await voids(id)).toEqual([expect.objectContaining({ fieldChanged: "needsReimbursement,reimburseePersonId,notePaymentType" })]);
    await expect(receiptService.setReimbursement(id, { needsReimbursement: true })).rejects.toMatchObject({ status: 400 });
    await receiptService.setReimbursement(id, { needsReimbursement: true, notePaymentType: "own_card" });
    expect(await detailOf(id)).toMatchObject({ notePaymentType: "own_card" });
  });

  it("a save that changes nothing keeps it", async () => {
    const { id } = await signedAndOpen(cardNote);
    await receiptService.edit(id, "submitter", { retailer: "Acme Hardware", noteReason: LOST });
    expect((await detailOf(id)).reviewedAt).not.toBeNull();
    expect(await voids(id)).toEqual([]);
  });

  it("the note then waits to be signed again, even after finance corrects a card charge", async () => {
    const { id } = await signedAndOpen(cardNote);
    actAs(FINANCE);
    await receiptService.edit(id, "finance", { receiptTotal: 20 });
    await receiptService.resubmit(id, "finance");
    expect(await stateOf(id)).toBe("submitter_review");
    expect(ports.calls.pushes).toHaveLength(0);
    actAs(ALICE);
    await signOwn(id);
    expect(await stateOf(id)).toBe("receipt_finalized");
    expect(await signatures(id)).toHaveLength(2);
  });
});
