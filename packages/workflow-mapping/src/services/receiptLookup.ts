import { httpError } from "@checkin/component-kit";
import { db, type Tx } from "../db";
import { EDITABLE_RECEIPT_WHERE, type NewWorkflowAuditEvent, type ReceivedReceipt, type ReceivedReceiptLineStatusRow } from "../db/schema";
import { insertAuditEvent } from "../lib/audit";
import { lineLockReason } from "../lib/line-lock";
import { parseStoredReceipt } from "../lib/parse-receipt";
import { getOrgId } from "../runtime";

/** The org's receipt by id, or 404. */
export async function loadReceipt(receiptId: number): Promise<ReceivedReceipt> {
  const received = await db.receivedReceipt.findUnique({ where: { id: receiptId } });
  if (!received || received.orgId !== await getOrgId()) throw httpError(404, "Not found");
  return received;
}

/** A line of an editable receipt with its receipt-line item, or 404 / 409 / 422. */
export async function loadEditableLine(receiptId: number, lineId: number) {
  const received = await loadReceipt(receiptId);
  assertEditable(received);

  const lineStatus = await db.receivedReceiptLineStatus.findUnique({ where: { id: lineId } });
  if (!lineStatus || lineStatus.receivedReceiptId !== receiptId) throw httpError(404, "Line not found");

  const parsed = parseStoredReceipt(received.receiptJson);
  if (!parsed.ok) throw httpError(422, parsed.error);
  const lineItem = parsed.receipt.lineItems.find((li) => li.receiptLineItemId === lineStatus.receiptLineItemId);
  if (!lineItem) throw httpError(404, "Line item not found in receipt");

  return { received, lineStatus, receipt: parsed.receipt, lineItem };
}

/** Lines are edited only in pending_review. */
export function assertEditable(received: Pick<ReceivedReceipt, "state">): void {
  const reason = lineLockReason(received);
  if (reason) throw httpError(409, reason);
}

/** Locks a line until the transaction ends and reads it, so what a write replaces can be logged. */
export async function lockLine(tx: Tx, id: number): Promise<ReceivedReceiptLineStatusRow | null> {
  await tx.$queryRaw`SELECT id FROM received_receipt_line_statuses WHERE id = ${id} FOR UPDATE`;
  return tx.receivedReceiptLineStatus.findUnique({ where: { id } });
}

/** Logs a line's stock count changing, by the actor of the write that changed it; nothing when it stays. */
export async function auditStockCount(
  tx: Tx,
  by: Omit<NewWorkflowAuditEvent, "eventType" | "details">,
  from: number | null,
  to: number | null,
): Promise<void> {
  if (from === to) return;
  await insertAuditEvent(tx, { ...by, eventType: "line_count_set", details: JSON.stringify({ from, to }) });
}

/** A mapping decision with the count it carries: a write that doesn't choose one clears it. */
type LineDecision = Partial<Pick<ReceivedReceiptLineStatusRow,
  "recognitionStatus" | "assignedGtin13" | "provisionalItemGtin13" | "proposedName" | "conversionFactor" | "conversionVersion">>
  & Pick<ReceivedReceiptLineStatusRow, "stockCount">;

async function writeEditableLine(tx: Tx, id: number, data: LineDecision): Promise<void> {
  const { count } = await tx.receivedReceiptLineStatus.updateMany({ where: { id, receivedReceipt: EDITABLE_RECEIPT_WHERE }, data });
  if (count !== 1) throw httpError(409, "Receipt is no longer editable");
}

/**
 * Write a line decision only if its receipt is still editable at write time, so a concurrent
 * proceed or apply cannot be followed by an edit to what was pushed. The audit rows, one for the
 * decision and one for a changed stock count, commit with it, so no edit lands unlogged. When
 * `unchanged` holds for the row, read under a row lock, nothing is written or logged and the
 * result is false.
 */
export async function updateEditableLine(
  edit: { received: ReceivedReceipt; lineStatus: ReceivedReceiptLineStatusRow },
  data: LineDecision,
  event: NewWorkflowAuditEvent,
  unchanged?: (current: ReceivedReceiptLineStatusRow) => boolean,
): Promise<boolean> {
  return db.$transaction(async (tx) => {
    const current = await lockLine(tx, edit.lineStatus.id);
    if (current && unchanged?.(current)) return false;
    await writeEditableLine(tx, edit.lineStatus.id, data);
    await insertAuditEvent(tx, event);
    const { eventType: _eventType, details: _details, ...by } = event;
    await auditStockCount(tx, by, current?.stockCount ?? null, data.stockCount);
    return true;
  });
}

/**
 * Set or clear only a line's stock count, logged as from and to. `stillMapped` is checked on the
 * locked row: a count is for one catalog item and factor, so a line remapped since is a 409.
 */
export async function setLineStockCount(
  edit: { lineStatus: ReceivedReceiptLineStatusRow },
  stockCount: number | null,
  by: Omit<NewWorkflowAuditEvent, "eventType" | "details">,
  stillMapped: (current: ReceivedReceiptLineStatusRow) => boolean,
): Promise<void> {
  await db.$transaction(async (tx) => {
    const current = await lockLine(tx, edit.lineStatus.id);
    if (!current || !stillMapped(current)) throw httpError(409, "This line changed since you opened it; check it and save again");
    await writeEditableLine(tx, edit.lineStatus.id, { stockCount });
    await auditStockCount(tx, by, current.stockCount, stockCount);
  });
}
