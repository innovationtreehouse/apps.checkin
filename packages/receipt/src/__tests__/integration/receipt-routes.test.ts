/** What the receipt routes store, answer and refuse, driven through the route factories. */
import { ServiceError } from "@checkin/component-kit";
import { beforeEach, describe, expect, it } from "vitest";
import type { AwaitedConfirmation, ReceiptPrincipal, ReceiptReimbursees, ReceiptRouteCtx } from "../../contract";
import { db } from "../../db";
import { receipts as routes } from "../../routes";
import type { DonorCheck } from "../../services/receiptService";
import { receiptService } from "../../services/receiptService";
import { describeDb } from "../helpers/db";
import { ALICE, BOB, FINANCE, actAs, actions, clearAll, configure, manualDetails, okOcr, recordingPorts, stateOf, storedBytes, textFile, unmergedPersonIds, uploadRead, confirmAsReimbursee, shownNow } from "../helpers/setup";

const URL_BASE = "https://app.example.org/api/receipts";
const NO_ACCOUNT = 300;
const BOARD: ReceiptPrincipal = { id: 500, name: "bea", firstName: "Bea", lastName: "Board", isAdult: true, isBoardMember: true };

let ports: ReturnType<typeof recordingPorts>;
let added: string[];

const reimbursees: ReceiptReimbursees = {
  search: async () => [],
  byId: async (id) => (id === NO_ACCOUNT ? { id, name: "Nora Noaccount", isAdult: true } : id === BOB.id ? { id, name: "Bob Baker", isAdult: true } : null),
  withoutAccount: async (ids) => ids.filter((id) => id === NO_ACCOUNT),
  named: async () => [],
  addNonMemberAdult: async (name) => {
    added.push(name);
    return { id: 301, name, isAdult: true };
  },
};

beforeEach(async () => {
  await clearAll();
  ports = recordingPorts();
  added = [];
  configure({ receiptSink: ports.receiptSink, donorSink: ports.donorSink, ocr: okOcr(), reimbursees });
});

/** A route call as the submitter, or as finance when `access` says so. */
function call(params: Record<string, string>, init?: RequestInit, access: ReceiptRouteCtx["access"] = "submitter", search = ""): ReceiptRouteCtx {
  return {
    req: new Request(`${URL_BASE}${search}`, init),
    params,
    access,
    financeActorId: access === "finance" ? FINANCE.id : null,
    submitterActorId: access === "submitter" ? ALICE.id : null,
  };
}
const json = (body: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

function form(fields: { file?: Buffer; data?: string }): RequestInit {
  const body = new FormData();
  if (fields.file) body.set("file", new File([new Uint8Array(fields.file)], "receipt.txt", { type: "text/plain" }));
  if (fields.data !== undefined) body.set("data", fields.data);
  return { method: "POST", body };
}

const anyDonor: DonorCheck = async () => {};

describeDb("the upload route", () => {
  it("stores the file and typed details as the caller's receipt, and delivers it", async () => {
    const file = textFile();
    await routes.upload(anyDonor)(call({}, form({ file, data: JSON.stringify({ details: manualDetails() }) })));
    const row = await db.receipt.findFirstOrThrow();
    expect(row).toMatchObject({ uploadedByUserId: ALICE.id, mimeType: "text/plain" });
    expect(await storedBytes(row.fileKey)).toBe(file.toString());
    expect(await stateOf(row.id)).toBe("receipt_finalized");
    expect(ports.calls.pushes).toHaveLength(1);
  });

  it.each<[string, () => RequestInit]>([
    ["no file", () => form({ data: "{}" })],
    ["details that are not JSON", () => form({ file: textFile(), data: "not json" })],
    ["a body that is not a form", () => json({ details: manualDetails() })],
    [
      "a new person to reimburse with no reimbursement",
      () => form({ file: textFile(), data: JSON.stringify({ details: manualDetails(), newReimbursee: { name: "Nadia New", isAdult: true } }) }),
    ],
  ])("refuses %s, and stores nothing", async (_what, init) => {
    await expect(routes.upload(anyDonor)(call({}, init()))).rejects.toMatchObject({ status: 400 });
    expect(await db.receipt.count()).toBe(0);
    expect(added).toEqual([]);
  });

  it("stores nothing when the host refuses the typed donor", async () => {
    const refuse: DonorCheck = async () => {
      throw new ServiceError(400, "Pick the donor from the list");
    };
    const data = JSON.stringify({ details: manualDetails(), isInKind: true, donor: { firstName: "Dana", lastName: "Donor", email: "dana@example.org" } });
    await expect(routes.upload(refuse)(call({}, form({ file: textFile(), data })))).rejects.toMatchObject({ status: 400, message: "Pick the donor from the list" });
    expect(await db.receipt.count()).toBe(0);
    expect(ports.calls.donors).toEqual([]);
  });
});

describeDb("the import route", () => {
  it("loads a batch, and refuses a body that is not JSON", async () => {
    actAs(FINANCE);
    await expect(routes.importBatch(call({}, { method: "POST", body: "not json" }, "finance"))).rejects.toMatchObject({ status: 400 });
    expect(await db.receipt.count()).toBe(0);

    const row = {
      importSourceId: "u1",
      qbTxnId: "qb-u1",
      qbEntity: "Purchase",
      retailer: "Old Store",
      receiptDate: "2023-03-01",
      shippingCents: 0,
      taxCents: 0,
      discountCents: 0,
      receiptTotalCents: 500,
      mimeType: "text/plain",
      fileBase64: Buffer.from("historical u1").toString("base64"),
      lineItems: [{ lineNumber: 1, description: "Old thing", quantity: 1, unitPriceCents: 500, totalPriceCents: 500, isDelayed: false }],
    };
    const bag = await routes.importBatch(call({}, json([row]), "finance"));
    expect(bag.ReceiptImportResult).toHaveLength(1);
    expect(await db.receiptDetail.findFirstOrThrow()).toMatchObject({ retailer: "Old Store", receiptTotalCents: 500, stage: "receipt_finalized" });
  });
});

describeDb("the submitter's routes", () => {
  it("hideCompleted leaves only what is still owed", async () => {
    const owed = await uploadRead(textFile(), "text/plain", { details: manualDetails(), needsReimbursement: true });
    const done = await uploadRead(textFile(), "text/plain", { details: manualDetails({ retailer: "Other Store" }) });
    expect(done.state).toBe("receipt_finalized");
    const ids = async (search: string) => {
      const { ReceiptView } = await routes.mine(call({}, undefined, "submitter", search));
      return (ReceiptView as Array<{ id: string }>).map((r) => r.id).sort();
    };
    expect(await ids("?hideCompleted=1")).toEqual([owed.id]);
    expect(await ids("?hideCompleted=0")).toEqual([owed.id, done.id].sort());
  });

  it("deletes one line, and refuses a line id that is not a number", async () => {
    const r = await uploadRead(textFile(), "text/plain", {});
    expect(r.state).toBe("submitter_review");
    const [line] = await db.receiptLineItem.findMany({ where: { receiptId: r.id } });
    await expect(routes.deleteLine(call({ id: r.id, lineItemId: "x" }))).rejects.toMatchObject({ status: 400 });
    expect(await db.receiptLineItem.count({ where: { receiptId: r.id } })).toBe(1);

    await routes.deleteLine(call({ id: r.id, lineItemId: String(line.id) }));
    expect(await db.receiptLineItem.count({ where: { receiptId: r.id } })).toBe(0);
    expect(await actions(r.id)).toContain("line_deleted");
  });

  it("serves a text receipt as a named file and audits the read; someone else gets a 404 and no audit row", async () => {
    const file = textFile();
    const r = await uploadRead(file, "text/plain", { details: manualDetails() });
    actAs(BOB);
    await expect(routes.file(call({ id: r.id }))).rejects.toMatchObject({ status: 404 });
    expect(await actions(r.id)).not.toContain("file_viewed");

    actAs(ALICE);
    const served = await routes.file(call({ id: r.id }));
    expect(served).toMatchObject({ contentType: "text/plain", filename: `receipt-${r.id}.txt`, row: { uploadedByUserId: ALICE.id } });
    expect(Buffer.from(served.row.fileBlob as Uint8Array).toString()).toBe(file.toString());
    expect(await actions(r.id)).toContain("file_viewed");
  });
});

describeDb("confirming a reimbursement for someone else", () => {
  it("a Board member's reason in the body is recorded; a body without one confirms nothing", async () => {
    const r = await uploadRead(textFile(), "text/plain", { details: manualDetails(), needsReimbursement: true, reimburseePersonId: NO_ACCOUNT });
    actAs(BOARD);
    for (const init of [{ method: "POST" }, json({ reason: 7 }), json({ reason: " " })]) {
      await expect(routes.confirmation(call({ id: r.id }, init))).rejects.toMatchObject({ status: 400 });
    }
    expect(await stateOf(r.id)).toBe("submitter_review");
    expect(ports.calls.pushes).toEqual([]);

    await routes.confirmation(call({ id: r.id }, json({ shown: await shownNow(r.id), reason: "Nora has no email address" })));
    expect(ports.calls.pushes[0].submitterConfirmation).toMatchObject({ confirmedByPersonId: NO_ACCOUNT, onBehalfByPersonId: BOARD.id, onBehalfReason: "Nora has no email address" });
  });

  it("answers 409 and audits no confirmation when the expense no longer waits for it", async () => {
    let awaiting: AwaitedConfirmation[] = [];
    configure({
      receiptSink: ports.receiptSink,
      reimbursees,
      submitterConfirmations: {
        awaiting: async () => awaiting,
        awaitingFor: async (ids) => awaiting.filter((a) => ids.includes(a.reimburseePersonId)),
        confirm: async () => false,
        confirmable: async (ids) => ids,
      },
    });
    const r = await uploadRead(textFile(), "text/plain", { details: manualDetails(), needsReimbursement: true, reimburseePersonId: BOB.id });
    actAs(BOB);
    await confirmAsReimbursee(r.id);
    awaiting = [{ receiptId: r.id, reimburseePersonId: BOB.id, changedFields: ["reimbursee"] }];

    await expect(routes.confirmation(call({ id: r.id }, json({ shown: await shownNow(r.id) })))).rejects.toMatchObject({ status: 409 });
    expect(await actions(r.id)).not.toContain("submitter_reconfirmed");
  });
});

describeDb("finance's routes", () => {
  it("rejects a receipt with the reason given, and not without one", async () => {
    const r = await uploadRead(textFile(), "text/plain", { details: manualDetails({ receiptDate: "2999-01-01" }) });
    expect(r.state).toBe("financial_review");
    actAs(FINANCE);
    for (const body of [{}, { reason: "  " }, { reason: "x".repeat(2001) }]) {
      await expect(routes.reject(call({ id: r.id }, json(body), "finance"))).rejects.toMatchObject({ status: 400 });
    }
    expect(await stateOf(r.id)).toBe("financial_review");

    await routes.reject(call({ id: r.id }, json({ reason: " personal purchase " }), "finance"));
    expect(await stateOf(r.id)).toBe("rejected");
    expect(await db.receiptAuditLog.findFirst({ where: { receiptId: r.id, action: "reject_financial" } })).toMatchObject({ userId: FINANCE.id, valueAfter: "personal purchase" });
    expect(ports.calls.pushes).toEqual([]);
  });

  it("the audit log names a merged person as the live one, and the stored rows keep the old id", async () => {
    const r = await uploadRead(textFile(), "text/plain", { details: manualDetails() });
    configure({ personIds: { ...unmergedPersonIds, liveIds: async (ids) => new Map(ids.map((id) => [id, id === ALICE.id ? 201 : id])) } });
    actAs(FINANCE);
    const { ReceiptAuditLog } = await routes.auditLogs(call({ id: r.id }, undefined, "finance"));
    expect(ReceiptAuditLog).toEqual(expect.arrayContaining([expect.objectContaining({ action: "uploaded", userId: 201 })]));
    expect(await db.receiptAuditLog.findFirst({ where: { receiptId: r.id, action: "uploaded" } })).toMatchObject({ userId: ALICE.id });
  });
});

describeDb("finance's duplicate routes", () => {
  /** A finalized receipt and a held re-upload of its file. */
  async function pair() {
    const file = textFile();
    const a = await uploadRead(file, "text/plain", { details: manualDetails() });
    const b = await uploadRead(file, "text/plain", { details: manualDetails() });
    expect([a.state, b.state]).toEqual(["receipt_finalized", "duplicate_flagged"]);
    actAs(FINANCE);
    return { a, b };
  }

  describe.each([
    ["notThisOne", routes.notThisOne],
    ["differentPurchases", routes.differentPurchases],
    ["keepThisOne", routes.keepThisOne],
  ] as const)("%s", (_name, route) => {
    it("refuses a body that names no receipt, and decides nothing", async () => {
      const { b } = await pair();
      for (const body of [{}, { otherId: "" }, { shownIds: [] }]) {
        await expect(route(call({ id: b.id }, json(body), "finance"))).rejects.toMatchObject({ status: 400 });
      }
      expect(await db.receiptPairDecision.count()).toBe(0);
      expect(await stateOf(b.id)).toBe("duplicate_flagged");
    });
  });

  it("Not this one and Different purchases each release the held copy", async () => {
    const first = await pair();
    await routes.notThisOne(call({ id: first.b.id }, json({ otherId: first.a.id }), "finance"));
    expect(await stateOf(first.b.id)).toBe("receipt_finalized");

    await clearAll();
    const second = await pair();
    await routes.differentPurchases(call({ id: second.b.id }, json({ shownIds: [second.a.id, second.b.id] }), "finance"));
    expect(await stateOf(second.b.id)).toBe("receipt_finalized");
  });

  it("Keep this one rejects the open copy and releases the kept one", async () => {
    const file = textFile();
    const open = await uploadRead(file, "text/plain", {});
    const kept = await uploadRead(file, "text/plain", { details: manualDetails() });
    actAs(FINANCE);
    await routes.keepThisOne(call({ id: kept.id }, json({ shownIds: [open.id, kept.id] }), "finance"));
    expect([await stateOf(open.id), await stateOf(kept.id)]).toEqual(["rejected", "receipt_finalized"]);
  });

  it("refuses a group decision made from a receipt already rejected", async () => {
    const file = textFile();
    const a = await uploadRead(file, "text/plain", { details: manualDetails({ receiptDate: "2999-01-01" }) });
    const b = await uploadRead(file, "text/plain", { details: manualDetails({ receiptDate: "2999-01-01" }) });
    actAs(FINANCE);
    await receiptService.rejectFinancial(a.id, "personal purchase");
    await expect(receiptService.differentPurchases(a.id, [a.id, b.id])).rejects.toMatchObject({ status: 409, message: "This receipt was decided after you opened it" });
    expect(await db.receiptPairDecision.count()).toBe(0);
    expect(await stateOf(b.id)).toBe("duplicate_flagged");
  });

  it("answers 409 when another receipt became a match while the decision was applied, and does not deliver the held one", async () => {
    const other = await uploadRead(textFile(), "text/plain", { details: manualDetails({ retailer: "Other Store" }) });
    const file = textFile();
    const a = await uploadRead(file, "text/plain", { details: manualDetails() });
    const b = await uploadRead(file, "text/plain", { details: manualDetails() });
    const c = await uploadRead(file, "text/plain", { details: manualDetails() });
    // B is released and delivered first; C is checked again only after that.
    configure({
      receiptSink: {
        ingestReceipt: async (r) => {
          await db.receiptDetail.update({ where: { id: other.id }, data: { retailer: "Acme Hardware" } });
          return ports.receiptSink.ingestReceipt(r);
        },
      },
    });
    actAs(FINANCE);
    await expect(receiptService.differentPurchases(c.id, [a.id, b.id, c.id])).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/^Recorded as different purchases, but this receipt is still held beside /),
    });
    expect([await stateOf(b.id), await stateOf(c.id)]).toEqual(["receipt_finalized", "duplicate_flagged"]);
    expect(await db.receipt.findUniqueOrThrow({ where: { id: c.id }, select: { pushedAt: true } })).toEqual({ pushedAt: null });
  });
});
