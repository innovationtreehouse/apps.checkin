// The reading drain: reads receipts waiting in `ocr_queued`, oldest first, after the mail run's
// capture and under its lease. An upload's own background read claims its receipt the same way,
// so no receipt is read twice.
import { db } from "../db";
import { DeadlineError } from "../lib/deadline";
import { withLivePeople } from "../lib/livePeople";
import { getOrgSettings } from "../lib/receipt-flow";
import { getOrgId, ports } from "../runtime";
import { readQueued } from "./receiptService";

/** Readings per drain, one at a time; the rest wait for the next run. */
export const DRAIN_CAP = 20;
/** Wall time of one drain. */
export const DRAIN_BUDGET_MS = 10 * 60_000;

export type DrainCounts = {
  /** Readings started: each landed in `uploaded` (then the pipeline) or `ocr_failed`. */
  read: number;
  /** Readings that threw; each is left in `auto_upload` for the interrupted-OCR sweep. */
  failed: number;
  /** Receipts still waiting when the drain ended. */
  waiting: number;
};

/**
 * Reads up to `cap` queued receipts, oldest `ocrQueuedAt` first, each charged to its uploader's
 * allowance. Stops at `deadline` (epoch ms), or at the first call that ran past it. A receipt
 * another reader claimed first is skipped. An uploader whose allowance is used up has their first
 * receipt put back and the rest passed over for this drain, which counts none of them against `cap`.
 * With reading switched off it reads nothing, and stops once reading is switched off mid-drain.
 */
export async function drainOcrQueue(deadline: number, cap = DRAIN_CAP): Promise<DrainCounts> {
  const orgId = await getOrgId();
  if (!(await getOrgSettings(orgId)).ocrEnabled) return { read: 0, failed: 0, waiting: await db.receiptDetail.count({ where: { orgId, state: "ocr_queued" } }) };
  const seen: string[] = [];
  const overAllowance = new Set<number>();
  const read: string[] = [];
  let failed = 0;
  drain: while (read.length + failed < cap && Date.now() < deadline) {
    const rows = await db.receiptDetail.findMany({
      where: { orgId, state: "ocr_queued", id: { notIn: seen }, receipt: { uploadedByUserId: { notIn: [...overAllowance] } } },
      select: { id: true, receipt: { select: { uploadedByUserId: true } } },
      orderBy: [{ ocrQueuedAt: "asc" }, { id: "asc" }],
      take: cap - read.length - failed,
    });
    if (rows.length === 0) break;
    const queued = await withLivePeople(rows.map((r) => ({ id: r.id, uploadedByUserId: r.receipt.uploadedByUserId })));
    for (const { id, uploadedByUserId } of queued) {
      seen.push(id);
      if (overAllowance.has(uploadedByUserId)) continue;
      if (Date.now() >= deadline) break drain;
      try {
        const uploader = await ports().reimbursees.byId(uploadedByUserId);
        const outcome = await readQueued(id, { id: uploadedByUserId, name: uploader?.name ?? null }, deadline);
        if (outcome === "read") read.push(id);
        if (outcome === "delayed") overAllowance.add(uploadedByUserId);
        if (outcome === "paused") break drain;
      } catch (err) {
        failed++;
        console.error(`[receipt] OCR failed for ${id}:`, err);
        if (err instanceof DeadlineError) break drain;
      }
    }
  }
  return { read: read.length, failed, waiting: await db.receiptDetail.count({ where: { orgId, state: "ocr_queued" } }) };
}
