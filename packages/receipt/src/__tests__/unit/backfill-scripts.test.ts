import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OcrData, OcrProvider, OcrResult } from "../../contract";
import { checkImportBatch } from "../../lib/importBatch";
import { messageIdOf, messagesOf, splitMbox, stableIdOf } from "../../../scripts/mbox-split";
import { bodyHasContent, prepMailDir, prepMessage, repeatedImages, sniffType, type PrepUnit } from "../../../scripts/prep-files";
import { ocrPathOf, readOcrRecord, runOcrBatch } from "../../../scripts/ocr-batch";
import { candidatesFor, indexByTotal, matchAll, packBatches, reconciles, readQbRows, unreadyReason, writeResult } from "../../../scripts/qb-match";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("synthetic image bytes")]);
const PDF = Buffer.from("%PDF-1.4\nsynthetic receipt\n%%EOF\n");

function mail(opts: { id?: string; body: string; parts?: { type: string; name: string; bytes: Buffer; inlineCid?: string }[] }): string {
  const head = [`From: shop@example.test`, `Subject: Your order`, `Date: Mon, 01 May 2023 10:00:00 +0000`, ...(opts.id ? [`Message-ID: <${opts.id}>`] : []), `MIME-Version: 1.0`];
  if (!opts.parts?.length) return [...head, "Content-Type: text/plain; charset=utf-8", "", opts.body, ""].join("\n");
  const lines = [...head, 'Content-Type: multipart/mixed; boundary="b1"', "", "--b1", "Content-Type: text/plain; charset=utf-8", "", opts.body];
  for (const p of opts.parts) {
    lines.push("--b1", `Content-Type: ${p.type}; name="${p.name}"`, "Content-Transfer-Encoding: base64");
    lines.push(p.inlineCid ? `Content-Disposition: inline; filename="${p.name}"` : `Content-Disposition: attachment; filename="${p.name}"`);
    if (p.inlineCid) lines.push(`Content-ID: <${p.inlineCid}>`);
    lines.push("", p.bytes.toString("base64"));
  }
  lines.push("--b1--", "");
  return lines.join("\n");
}

const mbox = (...messages: string[]) => messages.map((m) => `From sender@example.test Mon May  1 10:00:00 2023\n${m}\n`).join("");

/** Feeds the text in small chunks, so lines cross chunk boundaries. */
const chunked = (text: string, size = 7) => Readable.from(Array.from({ length: Math.ceil(text.length / size) }, (_, i) => Buffer.from(text.slice(i * size, (i + 1) * size))));

async function collect(gen: AsyncIterable<Buffer>): Promise<string[]> {
  const out: string[] = [];
  for await (const m of gen) out.push(m.toString());
  return out;
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "receipt-backfill-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("mbox-split", () => {
  it("splits on From lines after a blank line and unescapes >From lines", async () => {
    const text = mbox(mail({ id: "a@x", body: "first\n>From the shop\nFrom inside a paragraph" }), mail({ id: "b@x", body: "second" }));
    const messages = await collect(messagesOf(chunked(text)));
    expect(messages).toHaveLength(2);
    expect(messages[0]).toContain("\nFrom the shop\n");
    expect(messages[0]).toContain("From inside a paragraph");
    expect(messages[0].startsWith("From: shop@example.test")).toBe(true);
    expect(messages[1]).toContain("second");
  });

  it("names a message by its Message-ID, folded or not, and by its bytes without one", () => {
    const folded = Buffer.from("Subject: x\nMessage-ID:\n <a@x>\n\nbody");
    expect(messageIdOf(folded)).toBe("<a@x>");
    expect(stableIdOf(folded)).toBe(stableIdOf(Buffer.from("Message-ID: <a@x>\nSubject: other\n\nother body")));
    expect(stableIdOf(Buffer.from("Subject: x\n\none"))).not.toBe(stableIdOf(Buffer.from("Subject: x\n\ntwo")));
  });

  it("writes one file per message and counts a resent message once", async () => {
    const text = mbox(mail({ id: "a@x", body: "one" }), mail({ id: "a@x", body: "one again" }), mail({ id: "b@x", body: "two" }));
    const out = join(dir, "mail");
    expect(await splitMbox(chunked(text), out)).toEqual({ messages: 3, written: 2, repeats: 1 });
    expect(readdirSync(out)).toHaveLength(2);
    expect(await splitMbox(chunked(text), out)).toEqual({ messages: 3, written: 0, repeats: 3 });
  });

  it("writes nothing on a dry run and stops at the limit", async () => {
    const text = mbox(mail({ id: "a@x", body: "one" }), mail({ id: "b@x", body: "two" }));
    const out = join(dir, "dry");
    expect(await splitMbox(chunked(text), out, { dryRun: true, limit: 1 })).toEqual({ messages: 1, written: 1, repeats: 0 });
    expect(existsSync(out)).toBe(false);
  });
});

describe("prep-files", () => {
  it("records the body and each attachment, typed by content", async () => {
    const raw = mail({ body: "Order 123: Widget x1 $5.00 Total $5.00", parts: [{ type: "application/octet-stream", name: "receipt.pdf", bytes: PDF }, { type: "image/png", name: "photo.png", bytes: PNG }] });
    const { files, skipped } = await prepMessage("m1", Buffer.from(raw));
    expect(skipped).toEqual([]);
    expect(files.map((f) => [f.unit.kind, f.unit.mimeType])).toEqual([
      ["body", "text/plain"],
      ["file", "application/pdf"],
      ["file", "image/png"],
    ]);
    expect(files.map((f) => f.unit.unitId)).toEqual(files.map((f) => `m1:${f.unit.sha256.slice(0, 16)}`));
    expect(files[1].bytes.equals(PDF)).toBe(true);
  });

  it("gives a file the same id whatever else in its message is skipped", async () => {
    const other = Buffer.concat([PNG, Buffer.from("other")]);
    const raw = Buffer.from(mail({ body: "Order 9 Widget total $5.00", parts: [{ type: "image/png", name: "a.png", bytes: other }, { type: "application/pdf", name: "r.pdf", bytes: PDF }] }));
    const { createHash } = await import("node:crypto");
    const pdfId = async (ignore: Set<string>) => (await prepMessage("m9", raw, { ignoreHashes: ignore })).files.find((f) => f.unit.mimeType === "application/pdf")?.unit.unitId;
    const before = await pdfId(new Set());
    expect(before).toBeDefined();
    expect(await pdfId(new Set([createHash("sha256").update(other).digest("hex")]))).toBe(before);
  });

  it("skips an empty body, an HTML-embedded image, an unaccepted type and a listed hash", async () => {
    const other = Buffer.concat([PNG, Buffer.from("other")]);
    const raw = mail({
      body: "See attached.\n<https://example.test/x>",
      parts: [
        { type: "image/png", name: "logo.png", bytes: PNG, inlineCid: "logo" },
        { type: "application/zip", name: "a.zip", bytes: Buffer.from("PK\x03\x04zip") },
        { type: "image/png", name: "banner.png", bytes: other },
      ],
    });
    const { createHash } = await import("node:crypto");
    const ignore = new Set([createHash("sha256").update(other).digest("hex")]);
    const { files, skipped } = await prepMessage("m2", Buffer.from(raw), { ignoreHashes: ignore });
    expect(files).toEqual([]);
    expect(skipped.map((s) => s.reason)).toEqual(["an image embedded in the message's HTML", "not a type a receipt may have (application/zip)", "on the ignore list"]);
    expect((await prepMessage("m2", Buffer.from(raw), { keepInline: true })).files.map((f) => f.unit.mimeType)).toEqual(["image/png", "image/png"]);
  });

  it("sniffs accepted binary types and refuses others", () => {
    expect(sniffType(PNG)).toBe("image/png");
    expect(sniffType(PDF)).toBe("application/pdf");
    expect(sniffType(Buffer.from("plain words"))).toBeNull();
    expect(bodyHasContent("see attached")).toBe(false);
    expect(bodyHasContent("Widget $5.00 total")).toBe(true);
  });

  it("writes the files and the manifest, and lists images that recur across messages", async () => {
    const mailDir = join(dir, "mail");
    mkdirSync(mailDir);
    for (const id of ["a", "b", "c"]) writeFileSync(join(mailDir, `${id}.eml`), mail({ body: `Order ${id} Widget total $5.00`, parts: [{ type: "image/png", name: "p.png", bytes: PNG }] }));
    const manifest = await prepMailDir(mailDir, join(dir, "prep"));
    expect(manifest.units).toHaveLength(6);
    expect(readFileSync(join(dir, "prep", manifest.units[1].path)).equals(PNG)).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, "prep", "manifest.json"), "utf-8")).units).toHaveLength(6);
    expect(Object.values(repeatedImages(manifest))).toEqual([3]);
  });
});

const unit = (unitId: string, over: Partial<PrepUnit> = {}): PrepUnit => ({
  unitId,
  messageId: unitId.split(":")[0],
  kind: "file",
  path: `files/${unitId.replace(":", "-")}.png`,
  mimeType: "image/png",
  bytes: PNG.length,
  sha256: "x",
  subject: "",
  date: "",
  ...over,
});

const reading = (over: Partial<OcrData> = {}): OcrData => ({
  retailer: "Acme Hardware",
  receiptDate: "2023-05-01",
  currency: "USD",
  shipping: 1,
  tax: 0.5,
  discount: 0,
  receiptTotal: 11.5,
  lineItems: [{ description: "Bolt", quantity: 2, unitPrice: 5, isDelayed: false }],
  ...over,
});

function stage(units: PrepUnit[]) {
  for (const u of units) {
    mkdirSync(join(dir, "files"), { recursive: true });
    writeFileSync(join(dir, u.path), PNG);
  }
}

describe("ocr-batch", () => {
  it("saves readings and refusals, skips them on a re-run, and stops on a service failure without saving it", async () => {
    const units = [unit("a:1"), unit("b:1"), unit("c:1"), unit("d:1")];
    stage(units);
    const answers: OcrResult[] = [
      { success: true, data: reading() },
      { success: false, kind: "data", error: "no line items were found" },
      { success: false, kind: "system", error: "the reading service did not answer" },
    ];
    const extract = vi.fn<OcrProvider["extract"]>(async () => answers.shift() ?? { success: true, data: reading() });
    const first = await runOcrBatch(dir, units, { extract });
    expect(first).toEqual({ read: 1, failed: 1, cached: 0, stoppedBy: "c:1: the reading service did not answer" });
    expect(readOcrRecord(dir, "a:1")?.result.success).toBe(true);
    expect(readOcrRecord(dir, "b:1")?.result.success).toBe(false);
    expect(existsSync(ocrPathOf(dir, "c:1"))).toBe(false);
    expect(extract).toHaveBeenCalledWith(PNG, "image/png");

    const second = await runOcrBatch(dir, units, { extract });
    expect(second).toEqual({ read: 2, failed: 0, cached: 2 });
    expect(extract).toHaveBeenCalledTimes(5);

    expect((await runOcrBatch(dir, units.slice(0, 1), { extract }, { force: true })).read).toBe(1);
  });
});

describe("qb-match", () => {
  const qb = [
    { qbId: "100", entity: "Purchase", date: "2023-05-02", total: 11.5 },
    { qbId: "200", entity: "Bill", date: "2023-06-01", total: 20 },
    { qbId: "201", entity: "Bill", date: "2023-06-02", total: 20 },
    { qbId: "300", entity: "Purchase", date: "2023-07-01", total: "30.00" },
  ];

  function save(unitId: string, result: OcrResult) {
    mkdirSync(join(dir, "ocr"), { recursive: true });
    writeFileSync(ocrPathOf(dir, unitId), JSON.stringify({ unitId, result }));
  }

  it("checks that the lines come to the total and that a reading has what the import needs", () => {
    expect(reconciles(reading())).toBe(true);
    expect(reconciles(reading({ receiptTotal: 12 }))).toBe(false);
    expect(reconciles(reading({ lineItems: [{ description: "Bolt", quantity: 2, unitPrice: 5, totalPrice: 9, isDelayed: false }], receiptTotal: 10.5 }))).toBe(true);
    expect(unreadyReason(reading({ retailer: " " }))).toBe("no retailer was read");
    expect(unreadyReason(reading({ receiptDate: "May 1" }))).toBe("no date was read");
    expect(unreadyReason(reading({ receiptTotal: null }))).toBe("no total was read");
    expect(unreadyReason(reading())).toBeNull();
  });

  it("finds QuickBooks rows by total within the day window", () => {
    const byTotal = indexByTotal(qb);
    expect(candidatesFor(reading(), byTotal, 10).map((r) => r.qbId)).toEqual(["100"]);
    expect(candidatesFor(reading({ receiptDate: "2023-04-01" }), byTotal, 10)).toEqual([]);
    expect(candidatesFor(reading({ receiptDate: "2023-06-01", receiptTotal: 20 }), byTotal, 10).map((r) => r.qbId)).toEqual(["200", "201"]);
  });

  it("writes batches the import accepts and sends the rest to review with a reason", () => {
    const thirty = reading({ receiptDate: "2023-07-01", receiptTotal: 30, shipping: 0, tax: 0, lineItems: [{ description: "Saw", quantity: 1, unitPrice: 30, isDelayed: false }] });
    const units = [
      unit("m1:1"),
      unit("m1:2", { kind: "body", mimeType: "text/plain", path: "files/m1-2.txt" }),
      unit("m2:1"),
      unit("m3:1"),
      unit("m4:1"),
      unit("m5:1"),
      unit("m6:1"),
    ];
    stage(units.filter((u) => u.kind === "file"));
    writeFileSync(join(dir, "files/m1-2.txt"), "Acme Hardware Bolt x2 total 11.50");
    save("m1:1", { success: true, data: reading() });
    save("m1:2", { success: true, data: reading() });
    save("m2:1", { success: true, data: reading({ receiptDate: "2023-06-01", receiptTotal: 20, shipping: 0, tax: 0, lineItems: [{ description: "Rope", quantity: 1, unitPrice: 20, isDelayed: false }] }) });
    save("m3:1", { success: false, kind: "data", error: "no line items were found" });
    save("m4:1", { success: true, data: thirty });
    save("m5:1", { success: true, data: thirty });

    const result = matchAll(dir, units, qb, 10);
    expect(result.batches).toHaveLength(1);
    const [batch] = result.batches;
    expect(batch.map((r) => [r.importSourceId, r.qbTxnId, r.qbEntity, r.mimeType])).toEqual([["m1:1", "100", "Purchase", "image/png"]]);
    expect(batch[0]).toMatchObject({ receiptTotalCents: 1150, shippingCents: 100, taxCents: 50, lineItems: [{ lineNumber: 1, unitPriceCents: 500, totalPriceCents: 1000 }] });
    expect(checkImportBatch(batch).ok).toBe(true);
    expect(Object.keys(batch[0])).not.toContain("needsReimbursement");

    const reasons = Object.fromEntries(result.review.map((r) => [r.unitId, r.reason]));
    expect(reasons).toEqual({
      "m1:2": "the same purchase as m1:1, which is imported instead",
      "m2:1": "2 QuickBooks transactions at this total within 10 days",
      "m3:1": "the reading failed: no line items were found",
      "m4:1": "another message matched the same QuickBooks transaction",
      "m5:1": "another message matched the same QuickBooks transaction",
      "m6:1": "not read yet; run ocr-batch",
    });

    writeResult(dir, result);
    expect(readdirSync(join(dir, "batches"))).toEqual(["batch-001.json"]);
    writeResult(dir, { batches: [], review: [] });
    expect(readdirSync(join(dir, "batches"))).toEqual([]);
  });

  it("packs at most 50 rows a batch, under the body cap, and refuses a row too large alone", () => {
    const row = (i: number, size = 10) => ({ importSourceId: `u${i}`, qbTxnId: "q", retailer: "r", receiptDate: "2023-01-01", shippingCents: 0, taxCents: 0, discountCents: 0, receiptTotalCents: 1, mimeType: "image/png", fileBase64: "A".repeat(size), lineItems: [] });
    expect(packBatches(Array.from({ length: 120 }, (_, i) => row(i))).batches.map((b) => b.length)).toEqual([50, 50, 20]);
    const bySize = packBatches([row(1, 400), row(2, 400), row(3, 5000)], 1000);
    expect(bySize.batches.map((b) => b.map((r) => r.importSourceId))).toEqual([["u1"], ["u2"]]);
    expect(bySize.review).toEqual([{ unitId: "u3", reason: "the file is too large for the import route; upload it by hand" }]);
  });

  it("reads a ground-truth file and refuses one of the wrong shape", () => {
    writeFileSync(join(dir, "gt.json"), JSON.stringify([{ ...qb[0], vendor: "Acme", tax: 0.5, lines: [] }]));
    expect(readQbRows(join(dir, "gt.json"))).toEqual([qb[0]]);
    writeFileSync(join(dir, "bad.json"), JSON.stringify([{ id: 1 }]));
    expect(() => readQbRows(join(dir, "bad.json"))).toThrow(/not a QuickBooks ground-truth file/);
  });
});
