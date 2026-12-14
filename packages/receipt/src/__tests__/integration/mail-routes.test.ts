/** The mail route factories: path ids and JSON bodies are read before the service runs, and a held file leaves only through `file`. */
import { beforeEach, expect, it } from "vitest";
import { db } from "../../db";
import type { ReceiptRouteCtx } from "../../contract";
import * as mail from "../../routes/mail";
import { describeDb } from "../helpers/db";
import { actAs, ALICE, clearAll, configure, FINANCE, okOcr, storeFile, TEST_ORG_ID } from "../helpers/setup";

let seq = 0;
async function holdItem(mimeType = "application/pdf", orgId = TEST_ORG_ID): Promise<number> {
  const n = ++seq;
  const item = await db.receiptMailItem.create({
    data: {
      orgId,
      gmailMessageId: `route-m${n}`,
      attachmentHash: `route-h${n}-${Date.now()}`,
      receivedAt: new Date(),
      senderAddress: "stranger@elsewhere.test",
      status: "held",
      fileKey: await storeFile(Buffer.from(`%PDF-1.4 route ${n} ${Date.now()}`)),
      mimeType,
    },
  });
  return item.id;
}

const get = () => new Request("http://test/api/receipts/mail");
const post = (body: string) => new Request("http://test/api/receipts/mail", { method: "POST", headers: { "content-type": "application/json" }, body });
const json = (body: unknown) => post(JSON.stringify(body));
/** The finance view the host mounts these routes under. */
const ctx = (req: Request, params: Record<string, string> = {}): ReceiptRouteCtx => ({ req, params, access: "finance", financeActorId: FINANCE.id, submitterActorId: null });

beforeEach(async () => {
  await clearAll();
  configure({ ocr: okOcr(), people: { submitterByEmail: async (address) => (address === "alice@example.org" ? ALICE : null) } });
  actAs(FINANCE);
});

describeDb("held mail", () => {
  it("lists held items as the principal, auditing each one shown", async () => {
    const id = await holdItem();
    const out = await mail.listHeld(ctx(get()));
    expect(out.ReceiptMailItem).toEqual([expect.objectContaining({ id })]);
    expect(await db.receiptAuditLog.count({ where: { action: "mail_item_viewed", userId: FINANCE.id } })).toBe(1);
  });

  it("refuses every read without a principal", async () => {
    actAs(null);
    await expect(mail.listHeld(ctx(get()))).rejects.toMatchObject({ status: 401 });
  });

  it("assigns a held item from its JSON body", async () => {
    const id = await holdItem();
    const out = await mail.assign(ctx(json({ email: "alice@example.org" }), { id: String(id) }));
    expect(out.ReceiptMailItem).toMatchObject({ id, status: "assigned" });
    expect(await db.receipt.count()).toBe(1);
  });

  it("refuses a malformed id or body with 400 and leaves the item held", async () => {
    const id = await holdItem();
    await expect(mail.assign(ctx(json({ email: "alice@example.org" }), { id: "abc" }))).rejects.toMatchObject({ status: 400 });
    await expect(mail.discard(ctx(post("{not json"), { id: String(id) }))).rejects.toMatchObject({ status: 400 });
    await expect(mail.discard(ctx(json({ reason: " " }), { id: String(id) }))).rejects.toMatchObject({ status: 400 });
    expect((await db.receiptMailItem.findUniqueOrThrow({ where: { id } })).status).toBe("held");
    expect(await db.receipt.count()).toBe(0);
  });

  it("discards a held item with a reason, and answers a second discard with 404", async () => {
    const id = await holdItem();
    expect((await mail.discard(ctx(json({ reason: "Spam" }), { id: String(id) }))).ReceiptMailItem).toMatchObject({ id });
    expect((await db.receiptMailItem.findUniqueOrThrow({ where: { id } })).status).toBe("discarded");
    await expect(mail.discard(ctx(json({ reason: "Spam" }), { id: String(id) }))).rejects.toMatchObject({ status: 404 });
  });
});

describeDb("file", () => {
  it("serves a PDF under no filename and a text item as mail-item-<id>.txt, auditing each read", async () => {
    const pdf = await holdItem();
    const text = await holdItem("text/plain");

    const asPdf = await mail.file(ctx(get(), { id: String(pdf) }));
    expect(asPdf).toMatchObject({ row: { id: pdf }, contentType: "application/pdf", filename: undefined });
    const blob = asPdf.row.fileBlob;
    if (!(blob instanceof Uint8Array)) throw new Error("file served no bytes");
    expect(Buffer.from(blob).toString()).toContain("%PDF-1.4 route");

    expect(await mail.file(ctx(get(), { id: String(text) }))).toMatchObject({ contentType: "text/plain", filename: `mail-item-${text}.txt` });
    expect(await db.receiptAuditLog.count({ where: { action: "mail_file_viewed", userId: FINANCE.id } })).toBe(2);
  });

  it("answers another org's item, a discarded item, and a bad id without serving bytes", async () => {
    const foreign = await holdItem("application/pdf", "00000000-0000-0000-0000-000000000099");
    await expect(mail.file(ctx(get(), { id: String(foreign) }))).rejects.toMatchObject({ status: 404 });
    const gone = await holdItem();
    await mail.discard(ctx(json({ reason: "Spam" }), { id: String(gone) }));
    await expect(mail.file(ctx(get(), { id: String(gone) }))).rejects.toMatchObject({ status: 404 });
    await expect(mail.file(ctx(get(), { id: "0" }))).rejects.toMatchObject({ status: 400 });
    expect(await db.receiptAuditLog.count({ where: { action: "mail_file_viewed" } })).toBe(0);
  });
});

describeDb("ignored files", () => {
  it("discarding with ignoreFile lists the file, and removing it takes it off the list", async () => {
    const id = await holdItem();
    await mail.discard(ctx(json({ reason: "Newsletter", ignoreFile: true }), { id: String(id) }));
    const [entry] = (await mail.listIgnored(ctx(get()))).ReceiptIgnoredFileView as { id: number }[];
    expect(entry).toMatchObject({ addedByUserId: FINANCE.id });

    await mail.removeIgnored(ctx(get(), { id: String(entry.id) }));
    expect((await mail.listIgnored(ctx(get()))).ReceiptIgnoredFileView).toEqual([]);
    await expect(mail.removeIgnored(ctx(get(), { id: String(entry.id) }))).rejects.toMatchObject({ status: 404 });
    await expect(mail.removeIgnored(ctx(get(), { id: "x" }))).rejects.toMatchObject({ status: 400 });
  });

  it("answers ignoring an unknown receipt's file with 404", async () => {
    await expect(
      mail.ignoreReceiptFile(ctx(json({ reason: "dup" }), { id: "11111111-1111-4111-8111-111111111111" })),
    ).rejects.toMatchObject({ status: 404 });
  });
});

describeDb("catch-up and captured mail", () => {
  it("reports idle, and refuses a catch-up while no mailbox is bound", async () => {
    expect((await mail.catchUpState(ctx(get()))).ReceiptMailCatchUp).toMatchObject({ status: "idle" });
    await expect(mail.catchUp(ctx(post("{}")))).rejects.toMatchObject({ status: 409 });
  });

  it("lists no captured mail on a fresh org, and refuses a replay id that is not a number", async () => {
    expect((await mail.listCaptured(ctx(get()))).ReceiptMailMessageView).toEqual([]);
    await expect(mail.replay(ctx(post("{}"), { id: "nope" }))).rejects.toMatchObject({ status: 400 });
  });
});
