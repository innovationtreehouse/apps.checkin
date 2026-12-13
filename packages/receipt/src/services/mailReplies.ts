// Replies to mailed receipts, sent once every file in a message is settled. A verified sender gets
// one email naming what was accepted and what was refused. Each other person credited with a
// receipt from the message gets one email listing theirs, so a person whose name someone else
// mailed a receipt under hears about it.
// Each is handed to the host's email outbox under a key fixed per message and copy, so a second
// hand-over writes nothing, and a send that fails is the outbox's stuck item.
import { db } from "../db";
import type { MailAcknowledgement, MailPart, MailRefusal, ReceiptReplies } from "../contract";
import type { Prisma } from "../generated/prisma/client";
import { byDeadline } from "../lib/deadline";
import { DAY_MS } from "../lib/limits";
import { withLivePeople } from "../lib/livePeople";
import { getOrgId, rawMailRetentionDays, replies } from "../runtime";

/** Messages acknowledged per run; the rest wait for the next run. */
export const REPLY_CAP = 50;

/** The outbox key of one copy of one message's reply. */
export const replyKey = (noticeId: string): string => `receipt-mail-${noticeId}`;

type Headers = { name: string; value: string }[];

const first = (headers: Headers | undefined, name: string): string | undefined =>
  (headers ?? []).find((h) => h.name.toLowerCase() === name.toLowerCase())?.value.trim().toLowerCase();

/**
 * True for mail no person wrote, which is never answered: an auto-reply, a bounce, list or bulk
 * mail, or a message asking not to be auto-answered (RFC 3834 and the common vendor headers).
 */
export function isAutomated(payload: MailPart, address: string | null): boolean {
  const h = payload.headers;
  const autoSubmitted = first(h, "Auto-Submitted");
  if (autoSubmitted !== undefined && autoSubmitted.split(";")[0].trim() !== "no") return true;
  if (["bulk", "junk", "list"].includes(first(h, "Precedence") ?? "")) return true;
  if (["X-Autoreply", "X-Autorespond", "X-Auto-Response-Suppress"].some((n) => first(h, n) !== undefined)) return true;
  if (first(h, "Return-Path")?.replace(/\s/g, "") === "<>") return true;
  if (payload.mimeType.toLowerCase() === "multipart/report") return true;
  return address !== null && /^(mailer-daemon|postmaster)@/.test(address);
}

type Send = { stamp: Prisma.ReceiptMailReplyUpdateInput; ack: MailAcknowledgement };

/**
 * The copies still owed on a settled message's row. A verified sender gets one copy naming the
 * receipts, every refused file, and whether the message's copy expired with files never read;
 * neither goes alone, and a copy with no receipt is keyed as a refusal notice. Each other person credited with a receipt from the message gets one copy
 * listing theirs, even when the sender failed DMARC, so a forged From credited to the person it
 * names still reaches them. A sender who is credited gets only the sender's copy, naming their own.
 */
async function owedSends(out: ReceiptReplies, id: number): Promise<Send[]> {
  const row = await db.receiptMailReply.findUniqueOrThrow({ where: { id } });
  const refused = row.refusalSentAt ? [] : (row.refusals as unknown as MailRefusal[]);
  const base = { senderAddress: row.senderAddress, receivedAt: row.receivedAt, refused: [], unprocessed: false };
  // On a settled message, an unprocessed copy is one past retention.
  const unprocessed = (await db.receiptMailMessage.count({ where: { orgId: row.orgId, gmailMessageId: row.gmailMessageId, processedAt: null } })) > 0;
  const noticeId = (copy: string) => `${row.gmailMessageId}.${copy}`;
  const toSender = row.replyToSender && !row.senderSentAt;
  const sends: Send[] = [];

  const items = await db.receiptMailItem.findMany({ where: { gmailMessageId: row.gmailMessageId, receiptId: { not: null } }, orderBy: { id: "asc" }, select: { receiptId: true } });
  const receiptIds = items.flatMap((i) => (i.receiptId ? [i.receiptId] : []));
  if (receiptIds.length === 0) {
    if (toSender && (refused.length > 0 || unprocessed)) {
      sends.push({
        stamp: refused.length > 0 ? { senderSentAt: new Date(), refusalSentAt: new Date() } : { senderSentAt: new Date() },
        ack: { ...base, receiptIds: [], refused, unprocessed, to: row.senderAddress, mine: false, creditedName: null, noticeId: noticeId("refusalSentAt") },
      });
    }
    return sends;
  }
  const receipts = await withLivePeople(await db.receipt.findMany({ where: { id: { in: receiptIds } }, select: { id: true, uploadedByUserId: true } }));
  const byPerson = new Map<number, string[]>();
  for (const receiptId of receiptIds) {
    const person = receipts.find((r) => r.id === receiptId)?.uploadedByUserId;
    if (person !== undefined) byPerson.set(person, [...(byPerson.get(person) ?? []), receiptId]);
  }
  const credited = await Promise.all([...byPerson].map(async ([personId, theirs]) => ({ personId, theirs, contact: await out.contactOf(personId) })));
  const self = row.replyToSender ? credited.find((c) => c.contact?.email.toLowerCase() === row.senderAddress) : undefined;
  if (toSender) {
    sends.push({
      stamp: refused.length > 0 ? { senderSentAt: new Date(), refusalSentAt: new Date() } : { senderSentAt: new Date() },
      ack: { ...base, receiptIds: self ? self.theirs : receiptIds, refused, unprocessed, to: row.senderAddress, mine: self !== undefined, creditedName: self?.contact?.name ?? null, noticeId: noticeId("senderSentAt") },
    });
  }
  if (row.creditedSentAt) return sends;
  for (const copy of credited) {
    const { personId, theirs, contact } = copy;
    if (!contact || copy === self || row.creditedSentTo.includes(personId)) continue;
    sends.push({
      stamp: { creditedSentTo: { push: personId } },
      ack: { ...base, receiptIds: theirs, to: contact.email, mine: true, creditedName: contact.name, noticeId: noticeId(`credited.${personId}`) },
    });
  }
  return sends;
}

/**
 * Hand over every copy owed on each settled message. A message is settled when none of its files
 * is held or deferred and its captured copy is processed or past retention, so nothing more can be
 * refused or become a receipt; no copy goes out before then. A copy is stamped once the outbox
 * holds it; one that fails to hand over is tried again on a later run under the same key, and only
 * it. A row is finished once every copy is handed over. Past `deadline` (epoch ms) no hand-over
 * starts, and one abandoned at it is tried again on a later run. Does nothing while the host's mail
 * out is unbound. A row claimed and unfinished was tried outside the outbox and is never handed over.
 */
export async function sendMailReplies(deadline = Infinity): Promise<{ sent: number; failed: number }> {
  const out = replies();
  const counts = { sent: 0, failed: 0 };
  if (!out) return counts;
  const orgId = await getOrgId();
  const retained = new Date(Date.now() - rawMailRetentionDays() * DAY_MS);
  const owed = await db.$queryRaw<{ id: number }[]>`
    SELECT r.id FROM receipt_mail_replies r
    WHERE r.org_id = ${orgId} AND r.done_at IS NULL AND r.claimed_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM receipt_mail_items i WHERE i.gmail_message_id = r.gmail_message_id AND i.status IN ('held', 'deferred'))
      AND NOT EXISTS (
        SELECT 1 FROM receipt_mail_messages m
        WHERE m.org_id = r.org_id AND m.gmail_message_id = r.gmail_message_id AND m.processed_at IS NULL AND m.captured_at > ${retained}
      )
    ORDER BY r.id
    LIMIT ${REPLY_CAP}`;

  for (const { id } of owed) {
    if (Date.now() >= deadline) break;
    let sends: Send[];
    try {
      sends = await owedSends(out, id);
    } catch (err) {
      console.error("[receipt] mail acknowledgement could not be prepared for one message:", err);
      counts.failed++;
      continue;
    }

    let allHandedOver = true;
    for (const { stamp, ack } of sends) {
      let ok = false;
      if (Date.now() < deadline) {
        try {
          await byDeadline(deadline, "an acknowledgement hand-over", () => out.post(ack, replyKey(ack.noticeId)));
          ok = true;
        } catch (err) {
          console.error("[receipt] mail acknowledgement not handed to the outbox for one message:", err);
        }
      }
      if (ok) {
        await db.receiptMailReply.update({ where: { id }, data: stamp });
        counts.sent++;
      } else {
        allHandedOver = false;
        counts.failed++;
      }
    }
    if (allHandedOver) await db.receiptMailReply.update({ where: { id }, data: { doneAt: new Date() } });
  }
  return counts;
}
