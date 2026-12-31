import { apply, type ApplyOptions } from "@checkin/lifecycle";
import type { Prisma, Receipt, ReceiptDetail } from "../generated/prisma/client";
import { db, type Db, type Tx, type ReceiptUpdate } from "../db";
import type { ReceiptAuditAction } from "../lib/auditActions";
import { liveIds, withLivePeople } from "../lib/livePeople";
import { receiptMachine, type ReceiptEngine, type ReceiptEvent } from "../workflows/receipt.machine";

type Client = Db | Tx;

/** A move the receipt machine has no edge for from the state the receipt was read in. */
export class ReceiptMoveRefusedError extends Error {
  constructor(state: string, event: string) {
    super(`A receipt in state '${state}' cannot take '${event}'.`);
    this.name = "ReceiptMoveRefusedError";
  }
}

export class ReceiptStateConflictError extends Error {
  constructor(expected: string, actual: string | undefined) {
    super(`Receipt state conflict: expected '${expected}', found '${actual ?? "not_found"}'. Refresh and retry.`);
    this.name = "ReceiptStateConflictError";
  }
}

/**
 * A receipt and its details, flattened, without the file or its failure record (read on its own, for its own page),
 * without the donor's email or no-email box (donations holds them for the gift's page), without `ocrQueuedAt`, which only the drain's own query orders by. Its `state` is the enum column `stage`.
 */
type OmittedColumns = "fileBlob" | "fileKey" | "fileSize" | "donorSyncSeq" | "firstFailedAt" | "lastError" | "donorEmail" | "donorNoEmail";
export type ReceiptRow = Omit<Receipt, OmittedColumns> & Omit<ReceiptDetail, "id" | "orgId" | "ocrQueuedAt" | "stage"> & { state: ReceiptDetail["stage"] };

const listShape = {
  omit: { fileBlob: true, fileKey: true, fileSize: true, donorSyncSeq: true, firstFailedAt: true, lastError: true, donorEmail: true, donorNoEmail: true },
  include: { details: true },
} as const;

function flatten(r: Omit<Receipt, OmittedColumns> & { details: ReceiptDetail | null }): ReceiptRow {
  const { details, ...core } = r;
  if (!details) throw new Error(`receipt ${r.id} has no details row`);
  const { id: _id, orgId: _orgId, ocrQueuedAt: _queuedAt, stage, ...rest } = details;
  return { ...core, ...rest, state: stage };
}

/** What a move writes beside the state: the details columns, the receipt's own columns, and its audit row. */
export interface ReceiptMove {
  detail?: ApplyOptions<ReceiptEngine, "ReceiptDetail", "stage">["with"];
  core?: ReceiptUpdate;
  /** The move's audit row; null writes none. */
  audit: AuditEntry | null;
}

/** Marks the receipt stuck: keeps its first failure's time, and records this failure's error. */
export async function recordFailure(client: Client, receiptId: string, err: unknown): Promise<void> {
  const lastError = err instanceof Error ? err.message : String(err);
  await client.$executeRaw`UPDATE "receipts" SET "first_failed_at" = COALESCE("first_failed_at", NOW() AT TIME ZONE 'UTC'), "last_error" = ${lastError} WHERE "id" = ${receiptId}`;
}

/** A discarded or rejected receipt drops its donor as a cleared in-kind mark does; `sendDonorSync` then withdraws it from donations. */
const WITHDRAWS_DONOR: ReadonlySet<string> = new Set(["discarded", "rejected"]);
const DONOR_WITHDRAWN = {
  isInKind: false,
  donorFirstName: null,
  donorLastName: null,
  donorCompanyName: null,
  donorEmail: null,
  donorNoEmail: false,
  donorSync: "pending",
  donorSyncSeq: { increment: 1 },
} as const satisfies ReceiptUpdate;

/** A step that succeeds leaves the receipt no longer stuck. */
export const CLEARED = { firstFailedAt: null, lastError: null } as const;

/** How long a finalized receipt's own push may take before the undelivered receipt counts as stuck. */
export const PUSH_GRACE_MS = 10 * 60 * 1000;

/**
 * Finalized and not delivered, and either its push failed or it was finalized over PUSH_GRACE_MS
 * ago. The second arm catches a push that never recorded its failure: a crash after finalize, or a
 * failed `recordFailure`.
 */
export function stuckUndelivered(now = new Date()): Prisma.ReceiptWhereInput {
  const graceStart = new Date(now.getTime() - PUSH_GRACE_MS);
  return {
    pushedAt: null,
    details: { stage: "receipt_finalized" },
    OR: [{ firstFailedAt: { not: null } }, { auditLogs: { none: { action: "finalized" satisfies ReceiptAuditAction, changedAt: { gt: graceStart } } } }],
  };
}

/** When each matching receipt became stuck: its first failure, else its finalize, else its upload. */
export async function stuckSince(where: Prisma.ReceiptWhereInput): Promise<Map<string, Date>> {
  const rows = await db.receipt.findMany({
    where,
    select: {
      id: true,
      firstFailedAt: true,
      uploadedAt: true,
      auditLogs: { where: { action: "finalized" satisfies ReceiptAuditAction }, orderBy: { changedAt: "desc" }, take: 1, select: { changedAt: true } },
    },
  });
  return new Map(rows.map((r) => [r.id, r.firstFailedAt ?? r.auditLogs[0]?.changedAt ?? r.uploadedAt]));
}

/** A `.catch` for `recordFailure`: a failure that could not be recorded is logged, and the caller goes on. */
export const logUnrecorded = (receiptId: string) => (err: unknown) =>
  console.error(`[receipt] recording the failure of receipt ${receiptId} failed:`, err);

export const receiptRepo = {
  /** Org-scoped. Like every read here, it answers with the live people, not the stored ids. */
  async find(id: string, orgId: string, tx?: Tx): Promise<ReceiptRow | undefined> {
    const r = await (tx ?? db).receipt.findFirst({ where: { id, orgId }, ...listShape });
    return r ? (await withLivePeople([flatten(r)]))[0] : undefined;
  },

  /** Oldest upload first; with `paging`, that one page, newest upload first. */
  async list(where: Prisma.ReceiptWhereInput, paging?: { skip: number; take: number }): Promise<ReceiptRow[]> {
    const rows = paging
      ? await db.receipt.findMany({ where, ...listShape, orderBy: [{ uploadedAt: "desc" }, { id: "desc" }], ...paging })
      : await db.receipt.findMany({ where, ...listShape, orderBy: { uploadedAt: "asc" } });
    return withLivePeople(rows.map(flatten));
  },

  count: (where: Prisma.ReceiptWhereInput) => db.receipt.count({ where }),

  /** Each matching receipt's uploader, reimbursee and state, for counts that apply the conflict rule. */
  async listParties(where: Prisma.ReceiptWhereInput): Promise<Array<Pick<ReceiptRow, "id" | "uploadedByUserId" | "reimburseePersonId" | "state">>> {
    const rows = await db.receipt.findMany({
      where,
      select: { id: true, uploadedByUserId: true, reimburseePersonId: true, details: { select: { stage: true } } },
    });
    return withLivePeople(rows.flatMap((r) => (r.details ? [{ id: r.id, uploadedByUserId: r.uploadedByUserId, reimburseePersonId: r.reimburseePersonId, state: r.details.stage }] : [])));
  },

  /**
   * Moves the receipt by `event` from the state it was read in, `row.state`, and writes both tables
   * in one transaction, or in the caller's `tx`. Throws ReceiptMoveRefusedError when the machine has
   * no such move from that state, and ReceiptStateConflictError when the receipt has moved since,
   * in which case nothing is written.
   */
  async move(row: Pick<ReceiptRow, "id" | "orgId" | "state">, event: ReceiptEvent, set: ReceiptMove, actor: Actor | null, tx?: Tx): Promise<void> {
    if (!receiptMachine.events[event].from.includes(row.state)) throw new ReceiptMoveRefusedError(row.state, event);
    const write = async (client: Tx) => {
      const { audit: entry } = set;
      const moved = await apply(client, receiptMachine, { id: row.id, orgId: row.orgId }, event, {
        actor,
        where: { stage: row.state },
        with: set.detail,
        ...(entry ? { record: () => entry } : { record: "none" as const }),
      });
      if (!moved.applied) throw new ReceiptStateConflictError(row.state, moved.at ?? undefined);
      if (set.core && Object.keys(set.core).length) await client.receipt.update({ where: { id: row.id }, data: set.core });
      if (WITHDRAWS_DONOR.has(receiptMachine.events[event].to)) {
        await client.receipt.updateMany({ where: { id: row.id, donorSync: { not: "none" } }, data: DONOR_WITHDRAWN });
      }
    };
    await (tx ? write(tx) : db.$transaction(write));
  },

  listLineItems: (receiptId: string, tx?: Tx) =>
    (tx ?? db).receiptLineItem.findMany({ where: { receiptId }, orderBy: { lineNumber: "asc" } }),

  /** `userId` answers as the live person, so an uploader's old edits still read as theirs. */
  async listAuditLogs(receiptId: string) {
    const rows = await db.receiptAuditLog.findMany({ where: { receiptId }, orderBy: [{ changedAt: "asc" }, { id: "asc" }] });
    const live = await liveIds(rows.flatMap((r) => (r.userId === null ? [] : [r.userId])));
    return rows.map((r) => (r.userId === null ? r : { ...r, userId: live.get(r.userId) ?? r.userId }));
  },
};

export interface Actor {
  id: number;
  name: string | null;
}

export interface AuditEntry {
  action: ReceiptAuditAction;
  fieldChanged?: string | null;
  valueBefore?: string | null;
  valueAfter?: string | null;
  lineItemId?: number | null;
}

/** One audit row. A null actor is a system step. */
export async function audit(tx: Client, receiptId: string, actor: Actor | null, entry: AuditEntry): Promise<void> {
  await tx.receiptAuditLog.create({
    data: { receiptId, userId: actor?.id ?? null, username: actor?.name ?? null, ...entry },
  });
}
