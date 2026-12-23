import { randomUUID } from "node:crypto";
import { db, type Db, type Tx } from "../db";
import type { Prisma } from "../generated/prisma/client";
import { audit, type Actor } from "../repositories/receipt";
import { ServiceError } from "@checkin/component-kit";
import { create } from "@checkin/lifecycle";
import { receiptMachine, type ReceiptStart } from "../workflows/receipt.machine";
import type { ReceiptLimits } from "./limits";
import { deleteStoredFiles, receiptFileKey, sha256Hex } from "./fileStorage";
import { fileStore } from "../runtime";

/** The 429 for the org-wide daily upload limit, which refuses every uploader alike. */
export class OrgUploadLimitError extends ServiceError {
  constructor() {
    super(429, "Receipt uploads have reached today's limit. Try again tomorrow.");
    this.name = "OrgUploadLimitError";
  }
}

export interface NewLine {
  description: string;
  partNumber?: string | null;
  manufacturer?: string | null;
  quantity: number;
  unitPriceCents: number;
  totalPriceCents?: number;
  isDelayed?: boolean;
  lineNumber?: number;
}

export function toLineRows(lines: NewLine[]): Omit<Prisma.ReceiptLineItemCreateWithoutReceiptInput, "auditLogs">[] {
  return lines.map((li, i) => ({
    lineNumber: li.lineNumber ?? i + 1,
    description: li.description,
    partNumber: li.partNumber?.trim() || null,
    manufacturer: li.manufacturer?.trim() || null,
    quantity: li.quantity,
    unitPriceCents: li.unitPriceCents,
    totalPriceCents: li.totalPriceCents ?? Math.round(li.quantity * li.unitPriceCents),
    isDelayed: li.isDelayed ?? false,
  }));
}

export interface NewReceipt {
  orgId: string;
  actor: Actor;
  /** Null for a signed note in lieu of a receipt, whose `mimeType` is empty. */
  file: Buffer | null;
  mimeType: string;
  core?: Omit<Prisma.ReceiptCreateManyInput, "id" | "orgId" | "uploadedByUserId" | "fileKey" | "fileSize" | "fileHash" | "mimeType">;
  /** The details row; `state` is the machine's create state the receipt starts in. */
  detail: Omit<Prisma.ReceiptDetailUncheckedCreateWithoutReceiptInput, "orgId" | "stage"> & { state: ReceiptStart };
  lines: NewLine[];
  auditAction: string;
  /** Enforce the daily upload limits for this insert (every upload; the FINANCE import has its own caps). */
  limits?: ReceiptLimits;
  /** A mailed receipt: the per-person count is of the person's own mailed receipts only, against this limit. */
  mailLimit?: number;
  /** Runs inside the insert's transaction, so a failure rolls the receipt back with it. */
  afterInsert?: (tx: Tx, id: string) => Promise<unknown>;
}

/**
 * Insert a receipt under a transaction-scoped advisory lock on (org, file hash). The lock
 * serialises only identical files in one org, so a second concurrent upload always sees the first.
 * The (orgId, fileHash) index stays non-unique: a duplicate inserts and is flagged for a person.
 */
export async function insertReceipt(r: NewReceipt): Promise<string> {
  const id = randomUUID();
  // Refuses before storing anything in the common case; the check inside the transaction is the one that holds.
  if (r.limits) await checkUploadLimits(db, r.orgId, r.actor.id, r.file?.length ?? 0, r.limits, r.mailLimit);
  const [fileKey] = await putFiles([id], [r]);
  await removingFilesOnFailure([fileKey], () => db.$transaction((tx) => insertInto(tx, id, fileKey, r)));
  return id;
}

/** Insert several receipts in one transaction: every one of them, or none if any insert fails. */
export async function insertReceiptsTogether(rs: NewReceipt[], timeoutMs: number): Promise<string[]> {
  const ids = rs.map(() => randomUUID());
  const keys = await putFiles(ids, rs);
  await removingFilesOnFailure(keys, () =>
    db.$transaction(
      async (tx) => {
        for (const [i, r] of rs.entries()) await insertInto(tx, ids[i], keys[i], r);
      },
      { timeout: timeoutMs },
    ),
  );
  return ids;
}

/** Stores each file before its row exists, under its key; null for a receipt with none. A failed put takes back the ones before it. */
async function putFiles(ids: string[], rs: NewReceipt[]): Promise<(string | null)[]> {
  const keys: (string | null)[] = [];
  await removingFilesOnFailure(keys, async () => {
    for (const [i, r] of rs.entries()) {
      if (!r.file) {
        keys.push(null);
        continue;
      }
      const key = receiptFileKey(ids[i]);
      await fileStore().put(key, r.file, sha256Hex(r.file));
      keys.push(key);
    }
  });
  return keys;
}

async function removingFilesOnFailure<T>(keys: (string | null)[], work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    await deleteStoredFiles(keys);
    throw err;
  }
}

async function insertInto(tx: Tx, id: string, fileKey: string | null, r: NewReceipt): Promise<void> {
  // A receipt with no file hashes its own id, so it matches no other receipt's file.
  const fileHash = sha256Hex(r.file ?? Buffer.from(id));
  if (r.limits) await enforceUploadLimits(tx, r.orgId, r.actor.id, r.file?.length ?? 0, r.limits, r.mailLimit);
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${`${r.orgId}:${fileHash}`}, 0))`;
  await tx.receipt.create({
    data: {
      ...r.core,
      id,
      orgId: r.orgId,
      uploadedByUserId: r.actor.id,
      fileKey,
      fileSize: r.file?.length ?? null,
      fileHash,
      mimeType: r.mimeType,
      lineItems: { create: toLineRows(r.lines) },
    },
  });
  const { state, ...detail } = r.detail;
  await create(tx, receiptMachine, { ...detail, id, orgId: r.orgId }, state);
  await audit(tx, id, r.actor, { action: r.auditAction });
  await r.afterInsert?.(tx, id);
}

/**
 * Refuses (429) an upload that would pass a daily limit. The org-wide lock serialises uploads
 * so concurrent requests cannot all pass the same check; it is taken before the file-hash lock.
 */
async function enforceUploadLimits(
  tx: Tx,
  orgId: string,
  personId: number,
  bytes: number,
  limits: ReceiptLimits,
  mailLimit?: number,
): Promise<void> {
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${`${orgId}:upload-limits`}, 0))`;
  await checkUploadLimits(tx, orgId, personId, bytes, limits, mailLimit);
}

async function checkUploadLimits(
  client: Tx | Db,
  orgId: string,
  personId: number,
  bytes: number,
  limits: ReceiptLimits,
  mailLimit?: number,
): Promise<void> {
  const mailed = mailLimit !== undefined;
  const [used] = await client.$queryRaw<{ mineCount: number; mineBytes: number; allBytes: number }[]>`
    SELECT count(*) FILTER (
             WHERE uploaded_by_user_id = ${personId}
               AND (NOT ${mailed} OR (intake_source = 'email' AND NOT EXISTS (
                 SELECT 1 FROM receipt_audit_log a WHERE a.receipt_id = receipts.id AND a.action = 'mail_assigned'))))::int AS "mineCount",
           coalesce(sum(file_size) FILTER (WHERE uploaded_by_user_id = ${personId}), 0)::float8 AS "mineBytes",
           coalesce(sum(file_size), 0)::float8 AS "allBytes"
    FROM receipts
    WHERE org_id = ${orgId} AND uploaded_at > (now() AT TIME ZONE 'UTC') - interval '24 hours'`;
  if (used.mineCount + 1 > (mailLimit ?? limits.uploadsPerPersonPerDay)) {
    throw new ServiceError(429, "You have reached today's receipt upload limit. Try again tomorrow.");
  }
  if (used.mineBytes + bytes > limits.uploadBytesPerPersonPerDay) {
    throw new ServiceError(429, "You have reached today's upload size limit. Try again tomorrow.");
  }
  if (used.allBytes + bytes > limits.uploadBytesPerDay) {
    throw new OrgUploadLimitError();
  }
}
