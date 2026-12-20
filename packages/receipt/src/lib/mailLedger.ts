// A mailed message as one unit: which of its receipts is the body, and whether every other file
// has the data the body is compared with.
import { createHash } from "node:crypto";
import { db } from "../db";
import { ReceiptMailItemStatus } from "../generated/prisma/enums";

/** The ledger key of a message's one refusal note, which names what finance should hear of and keeps no file. */
export const REFUSAL_NOTE_KEY = createHash("sha256").update("receipt mail refusal note").digest("hex");

/** A message's refusal note, held or since discarded: never the ledger row of a file. */
export const isRefusalNote = (row: { attachmentHash: string }) => row.attachmentHash === REFUSAL_NOTE_KEY;

/** States of a receipt with no data yet: neither an OCR reading nor details a person typed. */
const NO_DATA: ReadonlySet<string> = new Set(["ocr_queued", "auto_upload", "ocr_failed"]);

/** Ledger statuses of a file still waiting on finance or a later run to become a receipt. */
const WAITING_ITEM: ReadonlySet<ReceiptMailItemStatus> = new Set([ReceiptMailItemStatus.held, ReceiptMailItemStatus.deferred]);

export type MessageReceipt = { id: string; state: string; body: boolean };

/**
 * A mailed message's receipts, and whether its body may be decided: every file other than the
 * body has data. A file held or deferred, or a receipt not yet read or whose reading failed,
 * keeps it waiting. A file discarded, refused, ignored or rejected stops counting.
 */
export async function messageFiles(orgId: string, gmailMessageId: string): Promise<{ receipts: MessageReceipt[]; ready: boolean }> {
  const items = await db.receiptMailItem.findMany({
    where: { orgId, gmailMessageId, attachmentHash: { not: REFUSAL_NOTE_KEY } },
    select: { status: true, receiptId: true },
  });
  const ids = items.flatMap((i) => (i.receiptId ? [i.receiptId] : []));
  const [files, details] = await Promise.all([
    db.receipt.findMany({ where: { id: { in: ids } }, select: { id: true, mimeType: true } }),
    db.receiptDetail.findMany({ where: { id: { in: ids } }, select: { id: true, stage: true } }),
  ]);
  const bodies = new Set(files.flatMap((f) => (f.mimeType === "text/plain" ? [f.id] : [])));
  const receipts = details.map((d) => ({ id: d.id, state: d.stage, body: bodies.has(d.id) }));
  const ready = !items.some((i) => WAITING_ITEM.has(i.status)) && receipts.every((r) => r.body || !NO_DATA.has(r.state));
  return { receipts, ready };
}

/** True for a mailed body whose message still has a file without data, so its checks must not run yet. */
export async function bodyWaits(receiptId: string): Promise<boolean> {
  const item = await db.receiptMailItem.findFirst({ where: { receiptId }, select: { orgId: true, gmailMessageId: true } });
  if (!item) return false;
  const { receipts, ready } = await messageFiles(item.orgId, item.gmailMessageId);
  return !ready && receipts.some((r) => r.id === receiptId && r.body);
}
