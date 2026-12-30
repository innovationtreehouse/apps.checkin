import { ServiceError, type StuckItem } from "@checkin/component-kit";
import type { Prisma } from "./generated/prisma/client";
import { db } from "./db";
import { OCR_FAILED_PREFIX } from "./lib/auditActions";
import { sendDonorSync } from "./lib/donor-sync";
import { getOrgSettings, pushReceipt, runFullFlow } from "./lib/receipt-flow";
import { DAY_MS } from "./lib/limits";
import { getOrgId, rawMailRetentionDays } from "./runtime";
import { dismissMailIntakeAlert, isMailIntakeAlertStep, mailIntakeAlertItems, type MailIntakeAlertItem, type MailIntakeAlertStep } from "./mailIntakeAlerts";
import { processCapturedMessage } from "./services/mailIntake";
import { retryOutcomeNotice, STUCK_NOTICE } from "./services/outcomeNotices";
import { stuckSince, stuckUndelivered } from "./repositories/receipt";

const FLOW = "flow" as const;
const PUSH = "push to mapping" as const;
const DONOR_SYNC = "donor sync" as const;
/** The Problems list's step for a captured email left unprocessed. */
export const MAIL_MESSAGE = "mail message" as const;
const OUTCOME_EMAIL = "outcome email" as const;
/** Every step `stuckItems` reports. */
export type ReceiptStuckStep = typeof FLOW | typeof PUSH | typeof DONOR_SYNC | typeof MAIL_MESSAGE | typeof OUTCOME_EMAIL | MailIntakeAlertStep;

/** How long a captured email or a queued receipt waits before the Problems list shows it: past one daily run. */
export const WAITING_NOTICE_MS = 25 * 60 * 60_000;

const STUCK_IN = {
  [FLOW]: () => ({ firstFailedAt: { not: null }, details: { stage: "flow_error" } }),
  [PUSH]: () => stuckUndelivered(),
  // The flow and the push send a pending donor sync themselves, so their receipts stay under those steps.
  [DONOR_SYNC]: () => ({ donorSync: "pending", firstFailedAt: { not: null }, details: { stage: { notIn: ["flow_error", "receipt_finalized"] } } }),
} satisfies Record<string, () => Prisma.ReceiptWhereInput>;

/** What a retry that left the receipt stuck answers; the error itself stays on the receipt's page. */
export const STILL_STUCK = "Retried, and it failed again; the receipt's page shows why";

/**
 * Captured emails unprocessed more than WAITING_NOTICE_MS after capture, including those whose stored copy
 * has expired: they stay listed until a person dismisses them.
 */
const stuckMail = (orgId: string, now = Date.now()): Prisma.ReceiptMailMessageWhereInput => ({
  orgId,
  processedAt: null,
  capturedAt: { lt: new Date(now - WAITING_NOTICE_MS) },
});

/** Whether a captured email's stored copy is past retention, by the same rule a replay applies. */
const copyExpired = (capturedAt: Date, now = Date.now()): boolean => now - capturedAt.getTime() >= rawMailRetentionDays() * DAY_MS;

/**
 * Receipts stuck in the flow (`flow_error`), finalized and not delivered to mapping, or elsewhere
 * with a failed donor sync still pending, timed by `stuckSince`; captured emails left unprocessed, timed from capture and marked `expired` once their stored copy is gone;
 * outcome emails not handed to the email outbox, timed by their first failure; and the undismissed mail intake alerts,
 * each with its line.
 */
export async function stuckItems(): Promise<(StuckItem<ReceiptStuckStep> | MailIntakeAlertItem)[]> {
  const orgId = await getOrgId();
  const steps = [FLOW, PUSH, DONOR_SYNC] as const;
  const [since, mail, notices, alerts] = await Promise.all([
    Promise.all(steps.map((step) => stuckSince({ orgId, ...STUCK_IN[step]() }))),
    db.receiptMailMessage.findMany({ where: stuckMail(orgId), select: { id: true, capturedAt: true }, orderBy: { capturedAt: "asc" } }),
    db.receiptOutcomeNotice.findMany({ where: { orgId, ...STUCK_NOTICE }, select: { id: true, receiptId: true, firstFailedAt: true } }),
    mailIntakeAlertItems(),
  ]);
  return [
    ...steps.flatMap((step, i) => [...since[i]].map(([id, failedAt]) => ({ id, step, href: `/receipts/${id}`, failedAt }))),
    ...mail.map((m) => ({ id: String(m.id), step: MAIL_MESSAGE, href: "/receipts/mail", failedAt: m.capturedAt, ...(copyExpired(m.capturedAt) && { expired: true as const }) })),
    ...notices.flatMap((n) => (n.firstFailedAt ? [{ id: String(n.id), step: OUTCOME_EMAIL, href: `/receipts/${n.receiptId}`, failedAt: n.firstFailedAt }] : [])),
    ...alerts,
  ];
}

/**
 * The library's own record of a dismissal from the Problems list: a mail intake alert gets its `dismissedAt`
 * stamped; every other step keeps no record here.
 */
export async function dismissStuckItem(item: { id: string; step: string }): Promise<void> {
  if (isMailIntakeAlertStep(item.step)) await dismissMailIntakeAlert(item);
}

/** What a replay from the Problems list that left the email unprocessed answers, with no error text. */
export const MAIL_STILL_STUCK = "Processed again, and it is still not done";

/**
 * Replays one stuck captured email; 404 unless it is listed, 409 when it is still not processed afterwards,
 * carrying the expiry message when its stored copy has expired.
 */
async function retryMail(id: string, by: ProblemRetrier | null): Promise<void> {
  const messageId = Number(id);
  const stuck = Number.isInteger(messageId) && (await db.receiptMailMessage.count({ where: { id: messageId, ...stuckMail(await getOrgId()) } })) > 0;
  if (!stuck) throw new ServiceError(404, "No captured email stuck in this step");
  const outcome = await processCapturedMessage(messageId, by && { id: by.userId, name: by.username }).catch((err: unknown) => {
    // The failure's kind and reason are recorded on the captured email.
    console.error(`[receipt] replaying mail message ${id} failed:`, err);
    return null;
  });
  if (outcome?.status !== "processed") throw new ServiceError(409, outcome?.status === "expired" ? outcome.message : MAIL_STILL_STUCK);
}

async function isStuck(id: string, step: keyof typeof STUCK_IN): Promise<boolean> {
  return (await db.receipt.count({ where: { id, orgId: await getOrgId(), ...STUCK_IN[step]() } })) > 0;
}

/** The person who pressed Retry. */
type ProblemRetrier = { userId: number; username: string | null };

/**
 * Runs `step` once for one stuck item. Safe to repeat: the flow runs only from `uploaded` or
 * `flow_error`, a push only for a finalized receipt not yet delivered, a donor sync sends the
 * receipt's current in-kind state under its donorSyncSeq, a mail message replay creates only what is missing, and an
 * outcome email's copies carry fixed outbox keys. An item not
 * stuck in `step` answers 404; one still stuck afterwards answers 409, with no error text.
 */
export async function retryStuckItem({ id, step }: { id: string; step: string }, by: ProblemRetrier | null = null): Promise<void> {
  if (step === MAIL_MESSAGE) return retryMail(id, by);
  if (step === OUTCOME_EMAIL) return retryOutcomeNotice(Number(id));
  if (step !== FLOW && step !== PUSH && step !== DONOR_SYNC) throw new ServiceError(404, `No step ${step} in receipt`);
  if (!(await isStuck(id, step))) throw new ServiceError(404, "No receipt stuck in this step");
  // A failure is recorded on the receipt, which the check below reads.
  const run = { [FLOW]: runFullFlow, [PUSH]: pushReceipt, [DONOR_SYNC]: sendDonorSync }[step];
  await run(id, null).catch((err: unknown) => console.error(`[receipt] retrying ${step} for receipt ${id} failed:`, err));
  if (await isStuck(id, step)) throw new ServiceError(409, STILL_STUCK);
}

/** Failed readings within a day that make the Problems list's reading line. */
export const READING_FAILURES_NOTICE_AT = 3;

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

/**
 * The Problems list's lines for reading that leaves nothing stuck: readings that failed
 * (`ocr_failed:<kind>`) in the day before `now`, once there are READING_FAILURES_NOTICE_AT of them;
 * and receipts waiting to be read longer than WAITING_NOTICE_MS, which a daily drain has passed by.
 * While automatic reading is switched off, receipts wait by design and make no line.
 * Counts only, with no error text or names.
 */
export async function problemNotices(now = new Date()): Promise<string[]> {
  const orgId = await getOrgId();
  const { ocrEnabled } = await getOrgSettings(orgId);
  const [failed, waiting] = await Promise.all([
    db.receiptAuditLog.count({
      where: { action: { startsWith: OCR_FAILED_PREFIX }, changedAt: { gt: new Date(now.getTime() - DAY_MS) }, receipt: { orgId } },
    }),
    db.receiptDetail.aggregate({
      where: { orgId, stage: "ocr_queued", ocrQueuedAt: { lt: new Date(now.getTime() - WAITING_NOTICE_MS) } },
      _count: { _all: true },
      _min: { ocrQueuedAt: true },
    }),
  ]);
  const lines = failed >= READING_FAILURES_NOTICE_AT ? [`Receipt reading failed ${failed} times in the last day`] : [];
  const oldest = waiting._min.ocrQueuedAt;
  if (ocrEnabled && oldest) {
    const days = Math.floor((now.getTime() - oldest.getTime()) / DAY_MS);
    lines.push(`${plural(waiting._count._all, "receipt")} waiting to be read, the oldest for ${plural(days, "day")}`);
  }
  return lines;
}
