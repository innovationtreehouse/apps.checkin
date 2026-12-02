// Where the next mail run reads the mailbox's Gmail history from. Written only under the mail
// lease, and every move is a compare-and-set on the history ID the run last read or wrote.
import { db } from "../db";

export interface MailCheckpoint {
  historyId: string;
  updatedAt: Date;
  backlog: number | null;
  priorBacklog: number | null;
}

/** One mailbox's checkpoint in one org; the address is lowercased, as it is stored. */
export interface CheckpointKey {
  orgId: string;
  mailboxAddress: string;
}

export const checkpointKey = (orgId: string, mailboxAddress: string): CheckpointKey => ({ orgId, mailboxAddress: mailboxAddress.toLowerCase() });

export function loadCheckpoint(key: CheckpointKey): Promise<MailCheckpoint | null> {
  return db.receiptMailCheckpoint.findUnique({
    where: { orgId_mailboxAddress: key },
    select: { historyId: true, updatedAt: true, backlog: true, priorBacklog: true },
  });
}

/** Writes the mailbox's first checkpoint; false when another run wrote one first. */
export async function startCheckpoint(key: CheckpointKey, historyId: string, now = new Date()): Promise<boolean> {
  const { count } = await db.receiptMailCheckpoint.createMany({
    data: [{ ...key, historyId, updatedAt: now, backlog: null, backlogExact: true, priorBacklog: null }],
    skipDuplicates: true,
  });
  return count === 1;
}

/** Moves the checkpoint from `from` to `to`; false when another writer moved it since this run last read or wrote it. */
export async function moveCheckpoint(key: CheckpointKey, from: string, to: string, now = new Date()): Promise<boolean> {
  if (from === to) return true;
  const { count } = await db.receiptMailCheckpoint.updateMany({ where: { ...key, historyId: from }, data: { historyId: to, updatedAt: now } });
  return count === 1;
}

/** Gmail's history IDs are unsigned 64-bit decimals, so they are compared as BigInt. */
export const isAfter = (a: string, b: string): boolean => BigInt(a) > BigInt(b);

/**
 * Stores the run's backlog beside the checkpoint at `at`, keeping the last figure as `priorBacklog`.
 * A run that could not count (`backlog` null) keeps the last known figure as `priorBacklog`.
 */
export async function recordBacklog(key: CheckpointKey, at: string, before: MailCheckpoint, backlog: { count: number; exact: boolean } | null): Promise<void> {
  await db.receiptMailCheckpoint.updateMany({
    where: { ...key, historyId: at },
    data: {
      backlog: backlog?.count ?? null,
      backlogExact: backlog?.exact ?? true,
      priorBacklog: backlog ? before.backlog : (before.backlog ?? before.priorBacklog),
    },
  });
}

/**
 * Whether the backlog grew on two runs in a row: the last run ended higher than the run before it,
 * and this run ended higher again. 50 → 80 → 120 grows; 0 → 300 → 203 does not.
 */
export function backlogGrowing(before: Pick<MailCheckpoint, "backlog" | "priorBacklog">, backlog: number): boolean {
  return before.backlog !== null && before.priorBacklog !== null && before.backlog > before.priorBacklog && backlog > before.backlog;
}
