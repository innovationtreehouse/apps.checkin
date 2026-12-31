// Sweeps for the host's existing daily cron handler. Each moves stranded receipts to a state a
// person acts on; none retries a step. Each is idempotent, capped, and returns counts only.
// Nothing here runs at boot or on its own schedule.
import { apply } from "@checkin/lifecycle";
import { db } from "../db";
import { bodyWaits } from "../lib/mailLedger";
import { recordFailure, type AuditEntry } from "../repositories/receipt";
import { getOrgId } from "../runtime";
import { receiptMachine } from "../workflows/receipt.machine";

export const OCR_INTERRUPTED_AFTER_MS = 10 * 60 * 1000;
export const CATCH_UP_CAP = 50;

/** A receipt left in `auto_upload` by a process that died mid-OCR moves to `ocr_failed`. */
export async function sweepInterruptedOcr(now = new Date()): Promise<{ swept: number; failed: number }> {
  const orgId = await getOrgId();
  const stuck = await db.receiptDetail.findMany({
    where: { orgId, stage: "auto_upload", ocrStartedAt: { lt: new Date(now.getTime() - OCR_INTERRUPTED_AFTER_MS) } },
    select: { id: true },
    orderBy: { ocrStartedAt: "asc" },
    take: CATCH_UP_CAP,
  });
  let swept = 0;
  let failed = 0;
  for (const { id } of stuck) {
    // One row failing leaves it for the next run; the rest still move.
    await apply(db, receiptMachine, { id, orgId }, "ocrInterrupted", {
      actor: null,
      with: { validationNotes: 'Automatic reading was interrupted. Press "Read it again", or type the details.' },
      record: (): AuditEntry => ({ action: "ocr_failed", valueAfter: "interrupted" }),
    })
      .then((moved) => {
        if (moved.applied) swept++;
      })
      .catch((err) => {
        failed++;
        console.error(`[receipt] interrupted OCR sweep failed for receipt ${id}:`, err);
      });
  }
  return { swept, failed };
}

export const STUCK_UPLOADED_AFTER_MS = 60 * 60 * 1000;

/**
 * A receipt left in `uploaded` by a flow that never ran its checks moves to `flow_error`, which
 * finance's queue lists and can restart. Its last audit entry (or its upload) dates the wait. A
 * mailed body waiting for its message's other files is not stuck.
 */
export async function sweepStuckUploaded(now = new Date()): Promise<{ swept: number; failed: number }> {
  const cutoff = new Date(now.getTime() - STUCK_UPLOADED_AFTER_MS);
  const orgId = await getOrgId();
  const rows = await db.receipt.findMany({
    where: { orgId, details: { stage: "uploaded" } },
    select: { id: true, uploadedAt: true, auditLogs: { select: { changedAt: true }, orderBy: { id: "desc" }, take: 1 } },
  });
  const old = rows.filter((r) => (r.auditLogs[0]?.changedAt ?? r.uploadedAt) < cutoff);
  const stuck: typeof old = [];
  for (const row of old) {
    if (stuck.length === CATCH_UP_CAP) break;
    if (!(await bodyWaits(row.id))) stuck.push(row);
  }
  let swept = 0;
  let failed = 0;
  for (const { id } of stuck) {
    // One row failing leaves it for the next run; the rest still move.
    await db
      .$transaction(async (tx) => {
        const moved = await apply(tx, receiptMachine, { id, orgId }, "uploadStalled", {
          actor: null,
          with: { validationNotes: "The automatic checks stopped before finishing. Restart the flow." },
          record: (): AuditEntry => ({ action: "pipeline_failed", fieldChanged: "state", valueBefore: "uploaded", valueAfter: "stuck in uploaded" }),
        });
        if (!moved.applied) return;
        await recordFailure(tx, id, "stuck in uploaded");
        swept++;
      })
      .catch((err) => {
        failed++;
        console.error(`[receipt] stuck-upload sweep failed for receipt ${id}:`, err);
      });
  }
  return { swept, failed };
}
