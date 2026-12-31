import { ServiceError } from "@checkin/component-kit";
import { isUniqueConstraintError } from "@checkin/pg-kit";
import { db } from "./db";
import type { Prisma } from "./generated/prisma/client";
import { getOrgId, ports } from "./runtime";

/** The Problems list's step for each mail intake alert, by the `kind` its row is stored under. */
export const MAIL_INTAKE_ALERT_STEPS = {
  history_expired: "mail history expired",
  backlog_growing: "mail backlog growing",
} as const;

export type MailIntakeAlertKind = keyof typeof MAIL_INTAKE_ALERT_STEPS;
export type MailIntakeAlertStep = (typeof MAIL_INTAKE_ALERT_STEPS)[MailIntakeAlertKind];

const KINDS = Object.keys(MAIL_INTAKE_ALERT_STEPS) as MailIntakeAlertKind[];

/** What each kind's row holds in `detail`: counts only. */
export interface MailIntakeAlertDetail {
  /** How old the expired checkpoint was when the run that last raised the alert found it expired. */
  history_expired: { checkpointAgeMs: number };
  /** The backlog after the run that last raised the alert, and after the run before; `backlogExact` false when the count stopped short. */
  backlog_growing: { backlog: number; priorBacklog: number; backlogExact: boolean };
}

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const fields = (detail: unknown): Record<string, unknown> => (typeof detail === "object" && detail !== null ? (detail as Record<string, unknown>) : {});

/**
 * The alert's line for the Problems list and the daily email; null when `detail` does not hold
 * its kind's counts. The expired checkpoint's date is `lastSeenAt` less its age, written by `day`.
 */
export async function mailIntakeAlertLine(kind: MailIntakeAlertKind, detail: unknown, lastSeenAt: Date, day: (at: Date) => Promise<string>): Promise<string | null> {
  const d = fields(detail);
  if (kind === "history_expired") {
    if (!isCount(d.checkpointAgeMs)) return null;
    const from = await day(new Date(lastSeenAt.getTime() - d.checkpointAgeMs));
    return `Receipt mail: Gmail no longer had the mailbox's change history from ${from}, so the last 30 days were read again instead. Mail older than 30 days that was never taken in can't be recovered.`;
  }
  if (!isCount(d.backlog) || !isCount(d.priorBacklog) || typeof d.backlogExact !== "boolean") return null;
  const waiting = d.backlogExact ? `${d.backlog}` : `at least ${d.backlog}`;
  return `Receipt mail: ${waiting} emails are waiting to be taken in, up from ${d.priorBacklog} after the last run. Run a catch-up from the mail page, or check the daily run is finishing.`;
}

/** A raised mail intake alert as the Problems list shows it: dismiss-only, timed from when it was raised. */
export interface MailIntakeAlertItem {
  id: string;
  step: MailIntakeAlertStep;
  href: string;
  failedAt: Date;
  alert: true;
  detail?: string;
}

/** Every undismissed mail intake alert, oldest first (by id when raised together), with its line where its `detail` holds its counts. */
export async function mailIntakeAlertItems(): Promise<MailIntakeAlertItem[]> {
  const rows = await db.receiptMailIntakeAlert.findMany({
    where: { orgId: await getOrgId(), dismissedAt: null, kind: { in: KINDS } },
    select: { id: true, kind: true, raisedAt: true, lastSeenAt: true, detail: true },
    orderBy: [{ raisedAt: "asc" }, { id: "asc" }],
  });
  const { orgDates } = ports();
  return Promise.all(rows.map(async (r) => {
    const kind = r.kind as MailIntakeAlertKind;
    const line = await mailIntakeAlertLine(kind, r.detail, r.lastSeenAt, (at) => orgDates.day(at));
    if (line === null) console.error(`[receipt] mail intake alert ${r.id} (${kind}) has no counts in its detail`);
    return { id: String(r.id), step: MAIL_INTAKE_ALERT_STEPS[kind], href: "/receipts/mail", failedAt: r.raisedAt, alert: true as const, ...(line !== null && { detail: line }) };
  }));
}

const kindOf = (step: string): MailIntakeAlertKind | undefined => KINDS.find((k) => MAIL_INTAKE_ALERT_STEPS[k] === step);

/** Whether `step` is a mail intake alert's step. */
export const isMailIntakeAlertStep = (step: string): boolean => kindOf(step) !== undefined;

/**
 * Raises one kind of alert: refreshes `lastSeenAt` and `detail` on its undismissed row, or adds a row
 * when none is listed. The partial unique index keeps one undismissed row per kind, so a run that
 * loses a race to add it refreshes the winner's row instead.
 */
export async function raiseMailIntakeAlert<K extends MailIntakeAlertKind>(orgId: string, kind: K, detail: MailIntakeAlertDetail[K], now = new Date()): Promise<void> {
  const listed: Prisma.ReceiptMailIntakeAlertWhereInput = { orgId, kind, dismissedAt: null };
  const row: Prisma.ReceiptMailIntakeAlertUncheckedCreateInput = { orgId, kind, raisedAt: now, lastSeenAt: now, detail };
  const refresh = () => db.receiptMailIntakeAlert.updateMany({ where: listed, data: { lastSeenAt: now, detail: row.detail } });
  if ((await refresh()).count > 0) return;
  try {
    await db.receiptMailIntakeAlert.create({ data: row });
  } catch (err) {
    if (!isUniqueConstraintError(err)) throw err;
    await refresh();
  }
}

/** Stamps `dismissedAt` on one undismissed alert, which then never lists again; 404 when it is not listed. */
export async function dismissMailIntakeAlert({ id, step }: { id: string; step: string }, now = new Date()): Promise<void> {
  const kind = kindOf(step);
  const alertId = Number(id);
  if (!kind || !Number.isSafeInteger(alertId)) throw new ServiceError(404, "No such mail intake alert");
  const { count } = await db.receiptMailIntakeAlert.updateMany({
    where: { id: alertId, orgId: await getOrgId(), kind, dismissedAt: null },
    data: { dismissedAt: now },
  });
  if (count === 0) throw new ServiceError(404, "No such mail intake alert");
}
