// The FINANCE mail queue: mailed receipts held for an unknown or unauthenticated
// sender, and those deferred for a known sender over their daily upload limit. Finance assigns
// each to a submitter, which runs it through the mailed intake as that person, releases a
// deferred one as its sender now, or discards it with a reason. Finance also keeps the ignore
// list of files intake skips. Every view of a held file and every action is audited.
import { z } from "zod";
import { db, type Db, type Tx } from "../db";
import type { ReceiptPrincipal } from "../contract";
import { getOrgId, ports, rawMailRetentionDays, requireActor } from "../runtime";
import { copyExpired, intakeDeferred, isRefusalNote, MAIL_CATCH_UP_BUDGET_MS, MAIL_CATCH_UP_CAP, mailRunState, processCapturedMessage, startMailRun, STORED_STATUSES, type CapturedOutcome, type DmarcVerdict } from "./mailIntake";
import { intakeMailedReceipt, readInBackground, settleLogged } from "./receiptService";
import { deleteStoredFiles, readStoredFile } from "../lib/fileStorage";
import type { ReceiptAuditAction } from "../lib/auditActions";
import { DAY_MS } from "../lib/limits";
import { MAIL_WARNING_MS } from "../lib/mailWarnings";
import { MAX_REASON } from "../lib/reasonLimits";
import { ServiceError } from "@checkin/component-kit";
import { MAIL_MESSAGE } from "../stuckItems";
import { ReceiptMailItemStatus } from "../generated/prisma/enums";

const ITEM_FIELDS = { id: true, receivedAt: true, senderAddress: true, status: true, holdReason: true, dmarcVerdict: true, mimeType: true, receiptId: true, refusal: true } as const;

const AssignSchema = z.union([
  z.object({ email: z.string().trim().min(1).max(320), remember: z.literal(true).optional() }).strict(),
  z.object({ release: z.literal(true) }).strict(),
  z.object({ claimed: z.literal(true) }).strict(),
]);
const REASON = z.string().trim().min(1, "A reason is required").max(MAX_REASON);
const IGNORABLE_STATES = new Set(["discarded", "rejected"]);
const DiscardSchema = z.object({ reason: REASON, ignoreFile: z.literal(true).optional(), notTheirs: z.literal(true).optional() }).strict();
const IgnoreSchema = z.object({ reason: REASON }).strict();

const IGNORED_FIELDS = { id: true, orgId: true, fileHash: true, reason: true, addedByUserId: true, createdAt: true } as const;

export const CANNOT_ASSIGN = "This receipt can't be assigned to that email";
export const CANNOT_REMEMBER = "Only mail whose sender check passed can be remembered as the assignee's address";
export const CANNOT_CONFIRM = "Only mail whose sender check passed can confirm the address as its claimant's";
export const NO_CLAIM = "Nobody is waiting for this address to be confirmed as theirs";
export const CANNOT_DISCARD_OWN = "You cannot discard mail from yourself or your household";
export const CANNOT_IGNORE_OWN = "You cannot ignore this file: a copy of it came from you or your household";

type Client = Tx | Db;

/** One audit row about a mail item; it belongs to no receipt, so the item id rides in valueBefore. A null actor is a system step. */
export const auditItem = (tx: Client, actor: ReceiptPrincipal | null, itemId: number, action: ReceiptAuditAction, valueAfter: string | null = null) =>
  tx.receiptAuditLog.create({
    data: { receiptId: null, userId: actor?.id ?? null, username: actor?.name ?? null, action, fieldChanged: "mail_item", valueBefore: String(itemId), valueAfter },
  });

/** One audit row about the ignore list; it belongs to no receipt, so no receipt's audit view returns it. */
const auditIgnored = (tx: Client, actor: ReceiptPrincipal, action: ReceiptAuditAction, fieldChanged: string, valueBefore: string, valueAfter: string) =>
  tx.receiptAuditLog.create({ data: { receiptId: null, userId: actor.id, username: actor.name, action, fieldChanged, valueBefore, valueAfter } });

/** Lists the file unless it already is; a new entry is audited against its source, `kind` and `sourceId`. */
async function addIgnored(tx: Tx, actor: ReceiptPrincipal, fileHash: string, reason: string, kind: string, sourceId: string) {
  const orgId = await getOrgId();
  const added = await tx.receiptIgnoredFile.createMany({ data: [{ orgId, fileHash, reason, addedByUserId: actor.id }], skipDuplicates: true });
  if (added.count === 1) await auditIgnored(tx, actor, "file_ignored", kind, sourceId, reason);
  return tx.receiptIgnoredFile.findUniqueOrThrow({ where: { orgId_fileHash: { orgId, fileHash } }, select: IGNORED_FIELDS });
}

function parse<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const result = schema.safeParse(input);
  if (!result.success) throw new ServiceError(400, result.error.issues.map((i) => i.message).join("; "));
  return result.data;
}

/** Whether any of these sender addresses may be the actor's or their household's. */
async function fromOwnHousehold(actor: ReceiptPrincipal, addresses: string[]): Promise<boolean> {
  const senders = (await ports().people.personIdsAt?.(addresses)) ?? [];
  if (senders.length === 0) return false;
  const conflicted = new Set([actor.id, ...(await ports().households.householdOf([actor.id]))]);
  return senders.some((id) => conflicted.has(id));
}

async function storedItem(id: number) {
  const item = await db.receiptMailItem.findFirst({
    where: { id, orgId: await getOrgId(), status: { in: STORED_STATUSES } },
    select: { ...ITEM_FIELDS, fileKey: true },
  });
  const fileBlob = item && (await readStoredFile(item.fileKey));
  if (!item || !fileBlob || !item.mimeType) throw new ServiceError(404, "Mail item not found");
  return { ...item, fileBlob, mimeType: item.mimeType };
}

/**
 * Captured emails not yet processed, for any reason, and not dismissed from the Problems list, whose stored copy
 * expires within MAIL_WARNING_MS of `now`. Those already expired are left out: the mail page marks them.
 */
export async function countUnprocessedMailExpiringSoon(now = Date.now()): Promise<number> {
  const expiredBefore = now - rawMailRetentionDays() * DAY_MS;
  const rows = await db.receiptMailMessage.findMany({
    where: { orgId: await getOrgId(), processedAt: null, capturedAt: { gt: new Date(expiredBefore), lt: new Date(expiredBefore + MAIL_WARNING_MS) } },
    select: { id: true, capturedAt: true },
  });
  const listed = await ports().problemDismissals.withoutDismissed(MAIL_MESSAGE, rows.map((r) => ({ id: String(r.id), failedAt: r.capturedAt })));
  return listed.length;
}

export const mailQueueService = {
  /**
   * Held and deferred items, oldest first. A held item's `heldAt` is when its hold began, its row's
   * creation where none was recorded, as the auto-discard counts it. Each one shown writes a view row.
   */
  async listHeld() {
    const actor = await requireActor();
    const rows = await db.receiptMailItem.findMany({
      where: { orgId: await getOrgId(), status: { in: STORED_STATUSES } },
      select: { ...ITEM_FIELDS, heldAt: true, createdAt: true },
      orderBy: [{ receivedAt: "asc" }, { id: "asc" }],
    });
    const items = rows.map(({ createdAt, ...i }) => ({ ...i, heldAt: i.status === ReceiptMailItemStatus.held ? (i.heldAt ?? createdAt) : null }));
    if (items.length > 0) {
      await db.receiptAuditLog.createMany({
        data: items.map((i) => ({
          receiptId: null,
          userId: actor.id,
          username: actor.name,
          action: "mail_item_viewed" satisfies ReceiptAuditAction,
          fieldChanged: "mail_item",
          valueBefore: String(i.id),
        })),
      });
    }
    return items;
  },

  async getFile(id: number): Promise<{ id: number; fileBlob: Uint8Array; mimeType: string }> {
    const actor = await requireActor();
    const item = await storedItem(id);
    await auditItem(db, actor, id, "mail_file_viewed");
    return { id, fileBlob: item.fileBlob, mimeType: item.mimeType };
  },

  /**
   * Make the stored file a receipt uploaded by the submitter this email resolves to, or, with
   * `release`, make a deferred file a receipt by its own sender now, outside their daily upload
   * limit for this file only. Nobody assigns or releases a receipt to themself or their own
   * household. The item flips to `assigned` in the receipt's own insert, so a concurrent assign,
   * release, retry or discard leaves no second receipt. With `remember`, the host approves the
   * sender address as the assignee's alias around that insert: both happen or neither does. With
   * `claimed`, the assignee is the person who added the sender address as theirs, and the address
   * is remembered as with `remember`.
   */
  async assign(id: number, rawInput: unknown) {
    const actor = await requireActor();
    const input = parse(AssignSchema, rawInput);
    const item = await storedItem(id);
    const release = "release" in input;
    if (release && item.status !== ReceiptMailItemStatus.deferred) throw new ServiceError(409, "Only a deferred mail item can be released");
    const claimed = "claimed" in input;
    const remember = claimed || ("remember" in input && input.remember === true);
    const rememberAlias = ports().people.rememberMailAlias;
    if (remember && item.dmarcVerdict !== ("pass" satisfies DmarcVerdict)) throw new ServiceError(409, claimed ? CANNOT_CONFIRM : CANNOT_REMEMBER);
    if (remember && !rememberAlias) throw new ServiceError(409, "Remembering a sender address is not available");
    const claimant = claimed ? ((await ports().people.mailClaimant?.(item.senderAddress)) ?? null) : null;
    if (claimed && !claimant) throw new ServiceError(409, NO_CLAIM);
    const email = release ? item.senderAddress : claimant ? claimant.email : "email" in input ? input.email.toLowerCase() : "";
    const assignee = await ports().people.submitterByEmail(email);
    // One answer for every unusable email (no one, several, unverified, not a submitter): no existence oracle.
    if (!assignee || (claimant && assignee.id !== claimant.personId)) throw new ServiceError(404, CANNOT_ASSIGN);
    const conflicted = [actor.id, ...(await ports().households.householdOf([actor.id]))];
    if (conflicted.includes(assignee.id)) {
      await auditItem(db, actor, id, "mail_assign_refused");
      throw new ServiceError(403, "You cannot assign a receipt to yourself or your household");
    }
    const auditClaim = (tx: Tx, newId: string) =>
      tx.receiptAuditLog.create({
        data: { receiptId: newId, userId: actor.id, username: actor.name, action: (release ? "mail_released" : "mail_assigned") satisfies ReceiptAuditAction, fieldChanged: "mail_item", valueBefore: String(id) },
      });
    const { fileBlob: _file, fileKey: _key, ...shown } = item;
    if (release) {
      const receiptId = await intakeDeferred(item, assignee, { uploadLimits: false, onClaim: auditClaim });
      void readInBackground(receiptId, assignee);
      return { ...shown, status: ReceiptMailItemStatus.assigned, receiptId };
    }
    const receiptId = await intakeMailedReceipt(assignee, Buffer.from(item.fileBlob), item.mimeType, async (tx, newId) => {
      const claimed = await tx.receiptMailItem.updateMany({
        where: { id, status: { in: STORED_STATUSES } },
        data: { status: ReceiptMailItemStatus.assigned, receiptId: newId, fileKey: null },
      });
      if (claimed.count !== 1) throw new ServiceError(409, "This mail item was already handled. Refresh and retry.");
      await auditClaim(tx, newId);
    }, {
      mailAllowance: false,
      heldFileKey: item.fileKey,
      aroundInsert: remember && rememberAlias
        ? (insert) => rememberAlias({ actorId: actor.id, personId: assignee.id, address: item.senderAddress, mailItemId: id }, insert)
        : undefined,
    });
    void readInBackground(receiptId, assignee);
    return { ...shown, status: ReceiptMailItemStatus.assigned, receiptId };
  },

  /**
   * An item from exactly this address that passed the sender check and became a receipt of this
   * person's, else null. A discarded receipt does not count: discarding is how a credited person
   * says the mail is not theirs.
   */
  async assignedPassingItem(address: string, personId: number): Promise<{ id: number } | null> {
    await requireActor();
    const orgId = await getOrgId();
    const items = await db.receiptMailItem.findMany({
      where: { orgId, senderAddress: address, status: ReceiptMailItemStatus.assigned, dmarcVerdict: "pass" satisfies DmarcVerdict, receiptId: { not: null } },
      select: { id: true, receiptId: true },
      orderBy: { id: "asc" },
    });
    const counted = await db.receipt.findMany({
      where: { id: { in: items.flatMap((i) => (i.receiptId ? [i.receiptId] : [])) }, orgId, uploadedByUserId: { in: await ports().personIds.storedIdsOf(personId) }, details: { isNot: { stage: "discarded" } } },
      select: { id: true },
    });
    const ids = new Set(counted.map((r) => r.id));
    const item = items.find((i) => i.receiptId && ids.has(i.receiptId));
    return item ? { id: item.id } : null;
  },

  /**
   * Discard a stored item with a reason. With `ignoreFile`, the same transaction lists its file
   * and discards every other stored item with that file, each audited with the same reason.
   * A discarded row keeps its fileKey, naming the deleted object for an admin restore. A refusal note keeps no file, so
   * it cannot be ignored: its ledger key is shared by every note. With `notTheirs`, the host drops
   * the waiting claim on the sender address around that transaction: both happen or neither does.
   * Nobody discards mail from themself or their own household, nor ignores a file while a stored
   * copy of it is from them.
   */
  async discard(id: number, rawInput: unknown) {
    const actor = await requireActor();
    const { reason, ignoreFile, notTheirs } = parse(DiscardSchema, rawInput);
    const orgId = await getOrgId();
    const dropClaim = ports().people.dropMailClaim;
    if (notTheirs && !dropClaim) throw new ServiceError(409, "Saying mail is not its claimant's is not available");
    const stored = await db.receiptMailItem.findFirst({ where: { id, orgId, status: { in: STORED_STATUSES } }, select: { senderAddress: true, attachmentHash: true } });
    if (!stored || (notTheirs && !stored.senderAddress)) throw new ServiceError(404, "Mail item not found");
    if (ignoreFile && isRefusalNote(stored)) throw new ServiceError(409, "This item keeps no file to ignore");
    const refuse = async (message: string) => {
      await auditItem(db, actor, id, "mail_discard_refused");
      throw new ServiceError(403, message);
    };
    if (await fromOwnHousehold(actor, [stored.senderAddress])) await refuse(CANNOT_DISCARD_OWN);
    const otherCopies = ignoreFile
      ? await db.receiptMailItem.findMany({ where: { orgId, attachmentHash: stored.attachmentHash, status: { in: STORED_STATUSES }, id: { not: id } }, select: { id: true, senderAddress: true } })
      : [];
    if (otherCopies.length > 0 && (await fromOwnHousehold(actor, [...new Set(otherCopies.map((c) => c.senderAddress))]))) await refuse(CANNOT_IGNORE_OWN);
    const run = () => db.$transaction(async (tx) => {
      const done = await tx.receiptMailItem.updateMany({ where: { id, orgId, status: { in: STORED_STATUSES } }, data: { status: ReceiptMailItemStatus.discarded } });
      if (done.count !== 1) throw new ServiceError(404, "Mail item not found");
      await auditItem(tx, actor, id, "mail_discarded", reason);
      const { attachmentHash, fileKey, gmailMessageId, ...item } = await tx.receiptMailItem.findUniqueOrThrow({
        where: { id },
        select: { ...ITEM_FIELDS, attachmentHash: true, fileKey: true, gmailMessageId: true },
      });
      const fileKeys = [fileKey];
      const messages = [gmailMessageId];
      if (ignoreFile) {
        await addIgnored(tx, actor, attachmentHash, reason, "mail_item", String(id));
        // Only the copies whose senders were checked: one held since then stays held.
        const copies = await tx.receiptMailItem.updateManyAndReturn({
          where: { id: { in: otherCopies.map((c) => c.id) }, orgId, status: { in: STORED_STATUSES } },
          data: { status: ReceiptMailItemStatus.discarded },
          select: { id: true, fileKey: true, gmailMessageId: true },
        });
        fileKeys.push(...copies.map((c) => c.fileKey));
        messages.push(...copies.map((c) => c.gmailMessageId));
        for (const copy of copies) await auditItem(tx, actor, copy.id, "mail_discarded", reason);
      }
      return { item, fileKeys, messages };
    });
    const { item, fileKeys, messages } = dropClaim && notTheirs ? await dropClaim({ actorId: actor.id, address: stored.senderAddress, mailItemId: id }, run) : await run();
    await deleteStoredFiles(fileKeys);
    for (const message of new Set(messages)) await settleLogged(orgId, message);
    return item;
  },

  /** Ignore-list entries, newest first. */
  async listIgnored() {
    await requireActor();
    return db.receiptIgnoredFile.findMany({ where: { orgId: await getOrgId() }, select: IGNORED_FIELDS, orderBy: [{ createdAt: "desc" }, { id: "desc" }] });
  },

  /** List a discarded or rejected receipt's file. Receipts already made from it are left as they are. */
  async ignoreReceiptFile(receiptId: string, rawInput: unknown) {
    const actor = await requireActor();
    const { reason } = parse(IgnoreSchema, rawInput);
    const receipt = await db.receipt.findFirst({ where: { id: receiptId, orgId: await getOrgId() }, select: { fileHash: true, details: { select: { stage: true } } } });
    if (!receipt) throw new ServiceError(404, "Receipt not found");
    if (!IGNORABLE_STATES.has(receipt.details?.stage ?? "")) throw new ServiceError(409, "Only a discarded or rejected receipt's file can be ignored");
    return db.$transaction((tx) => addIgnored(tx, actor, receipt.fileHash, reason, "receipt", receiptId));
  },

  /** Remove an entry; intake reads that file in mail it has not yet skipped. Audited like an add. */
  async removeIgnored(id: number) {
    const actor = await requireActor();
    const orgId = await getOrgId();
    return db.$transaction(async (tx) => {
      const entry = await tx.receiptIgnoredFile.findFirst({ where: { id, orgId }, select: IGNORED_FIELDS });
      const removed = entry && (await tx.receiptIgnoredFile.deleteMany({ where: { id, orgId } }));
      if (!entry || removed?.count !== 1) throw new ServiceError(404, "Ignored file not found");
      await auditIgnored(tx, actor, "file_unignored", "ignored_file", entry.fileHash, entry.reason);
      return entry;
    });
  },

  /** Whether a mail run holds the lease now (`running` or `idle`), and the last finished run's counts. */
  async catchUpState() {
    await requireActor();
    const { running, lastRunAt, lastRun } = await mailRunState();
    return { status: running ? "running" : "idle", lastRunAt, lastRun };
  },

  /**
   * Starts one mail intake pass with the catch-up cap and budget, after the request answers;
   * `busy` while the cron or another catch-up holds the lease. A start is audited with who asked
   * before the pass begins; if the audit write fails, no pass starts.
   */
  async catchUp() {
    const actor = await requireActor();
    const run = await startMailRun({
      cap: MAIL_CATCH_UP_CAP,
      budgetMs: MAIL_CATCH_UP_BUDGET_MS,
      beforeRun: () =>
        db.receiptAuditLog.create({
          data: { receiptId: null, userId: actor.id, username: actor.name, action: "mail_catch_up_started" satisfies ReceiptAuditAction, fieldChanged: "mail_intake", valueAfter: `cap ${MAIL_CATCH_UP_CAP}` },
        }),
    });
    if (run.status === "unbound") throw new ServiceError(409, "No receipt mailbox is set up.");
    if (run.status === "started") run.done.catch((err: unknown) => console.error("[receipt] mail catch-up run failed:", err));
    const { lastRunAt, lastRun } = await mailRunState();
    return { status: run.status, lastRunAt, lastRun };
  },

  /**
   * Every captured email not yet processed that no person has dismissed from the Problems list at its capture time,
   * oldest capture first: its id, times, why its last processing failed, whether its stored copy is past
   * retention, when a replay can no longer process it, and when that copy expires. Never its key or content.
   */
  async listUnprocessed(): Promise<{ id: number; receivedAt: Date; capturedAt: Date; processError: string | null; expired: boolean; expiresAt: Date }[]> {
    const now = Date.now();
    const rows = await db.receiptMailMessage.findMany({
      where: { orgId: await getOrgId(), processedAt: null },
      select: { id: true, receivedAt: true, capturedAt: true, processError: true },
      orderBy: [{ capturedAt: "asc" }, { id: "asc" }],
    });
    const listed = await ports().problemDismissals.withoutDismissed(
      MAIL_MESSAGE,
      rows.map((row) => ({ row, id: String(row.id), failedAt: row.capturedAt })),
    );
    const retentionMs = rawMailRetentionDays() * DAY_MS;
    return listed.map(({ row }) => ({ ...row, expired: copyExpired(row.capturedAt, now), expiresAt: new Date(row.capturedAt.getTime() + retentionMs) }));
  },

  /** Processes one captured email again from its stored copy, audited with who asked; the answer is the outcome alone. */
  async replay(id: number): Promise<CapturedOutcome> {
    return processCapturedMessage(id, await requireActor());
  },
};
