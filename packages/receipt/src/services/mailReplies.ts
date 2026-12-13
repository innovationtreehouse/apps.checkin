// Replies to mailed receipts. A verified sender gets one email per message, once every file in it
// is settled, naming what was accepted and what was refused. The person a receipt is credited to,
// when that is someone else, is told once the receipt exists, so a person whose name someone else
// mailed a receipt under hears about it.
// Each is handed to the host's email outbox under a key fixed per message and copy, so a second
// hand-over writes nothing, and a send that fails is the outbox's stuck item.
import { db } from "../db";
import type { MailAcknowledgement, MailPart, MailRefusal, ReceiptReplies } from "../contract";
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

type Send = { fields: ("senderSentAt" | "creditedSentAt" | "refusalSentAt")[]; ack: MailAcknowledgement };

/**
 * The copies still owed on a row. The sender's copy waits until the message is settled, and then
 * carries every refused file; refusals never go alone. It is keyed as a refusal notice when the
 * message made no receipt. The credited person's copy goes once the receipt exists, and the
 * sender's copy counts as it only when the two are the same person, so a forged From credited to
 * the person it names still reaches them.
 */
async function owedSends(out: ReceiptReplies, id: number, receiptId: string | null, settled: boolean): Promise<Send[]> {
  const row = await db.receiptMailReply.findUniqueOrThrow({ where: { id } });
  const refused = row.refusalSentAt ? [] : (row.refusals as unknown as MailRefusal[]);
  const base = { senderAddress: row.senderAddress, receivedAt: row.receivedAt };
  const noticeId = (field: Send["fields"][number]) => `${row.gmailMessageId}.${field}`;
  const toSender = settled && row.replyToSender && !row.senderSentAt;
  const sends: Send[] = [];

  if (!receiptId) {
    if (toSender && refused.length > 0) {
      sends.push({ fields: ["senderSentAt", "refusalSentAt"], ack: { ...base, receiptId: null, refused, to: row.senderAddress, mine: false, creditedName: null, noticeId: noticeId("refusalSentAt") } });
    }
    return sends;
  }
  // ponytail: a message whose files finance credits to different people acknowledges only the first; add a reply per receipt if that happens.
  const [receipt] = await withLivePeople([await db.receipt.findUniqueOrThrow({ where: { id: receiptId }, select: { uploadedByUserId: true } })]);
  const credited = await out.contactOf(receipt.uploadedByUserId);
  const sameAsSender = row.replyToSender && credited !== null && credited.email.toLowerCase() === row.senderAddress;
  const ack = { ...base, receiptId, refused: [] };
  if (toSender) {
    sends.push({
      fields: ["senderSentAt", ...(refused.length > 0 ? ["refusalSentAt" as const] : [])],
      ack: { ...ack, refused, to: row.senderAddress, mine: sameAsSender, creditedName: sameAsSender ? credited.name : null, noticeId: noticeId("senderSentAt") },
    });
  }
  if (credited && !sameAsSender && !row.creditedSentAt) {
    sends.push({ fields: ["creditedSentAt"], ack: { ...ack, to: credited.email, mine: true, creditedName: credited.name, noticeId: noticeId("creditedSentAt") } });
  }
  return sends;
}

/**
 * Hand over each owed copy: the credited person's once the message has a receipt, the sender's once
 * the message is settled. A message is settled when none of its files is held or deferred and its
 * captured copy is processed or past retention, so nothing more can be refused or become a receipt.
 * A copy is stamped once the outbox holds it; one that fails to hand over is tried again on a later
 * run under the same key. A settled row is finished once every copy is handed over. Past `deadline`
 * (epoch ms) no hand-over starts, and one abandoned at it is tried again on a later run. Does
 * nothing while the host's mail out is unbound. A row claimed and unfinished was tried outside the
 * outbox and is never handed over.
 */
export async function sendMailReplies(deadline = Infinity): Promise<{ sent: number; failed: number }> {
  const out = replies();
  const counts = { sent: 0, failed: 0 };
  if (!out) return counts;
  const orgId = await getOrgId();
  const retained = new Date(Date.now() - rawMailRetentionDays() * DAY_MS);
  // Settled rows first, so rows waiting on a held file never crowd them out of the cap.
  const owed = await db.$queryRaw<{ id: number; receiptId: string | null; settled: boolean }[]>`
    SELECT id, "receiptId", settled FROM (
      SELECT r.id, r.credited_sent_at, (
        SELECT i.receipt_id FROM receipt_mail_items i
        WHERE i.gmail_message_id = r.gmail_message_id AND i.receipt_id IS NOT NULL
        ORDER BY i.id LIMIT 1
      ) AS "receiptId", (
        NOT EXISTS (SELECT 1 FROM receipt_mail_items i WHERE i.gmail_message_id = r.gmail_message_id AND i.status IN ('held', 'deferred'))
        AND NOT EXISTS (
          SELECT 1 FROM receipt_mail_messages m
          WHERE m.org_id = r.org_id AND m.gmail_message_id = r.gmail_message_id AND m.processed_at IS NULL AND m.captured_at > ${retained}
        )
      ) AS settled
      FROM receipt_mail_replies r
      WHERE r.org_id = ${orgId} AND r.done_at IS NULL AND r.claimed_at IS NULL
    ) w
    WHERE settled OR ("receiptId" IS NOT NULL AND credited_sent_at IS NULL)
    ORDER BY settled DESC, id
    LIMIT ${REPLY_CAP}`;

  for (const { id, receiptId, settled } of owed) {
    if (Date.now() >= deadline) break;
    let sends: Send[];
    try {
      sends = await owedSends(out, id, receiptId, settled);
    } catch (err) {
      console.error("[receipt] mail acknowledgement could not be prepared for one message:", err);
      counts.failed++;
      continue;
    }

    let allHandedOver = true;
    for (const { fields, ack } of sends) {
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
        await db.receiptMailReply.update({ where: { id }, data: Object.fromEntries(fields.map((f) => [f, new Date()])) });
        counts.sent++;
      } else {
        allHandedOver = false;
        counts.failed++;
      }
    }
    if (allHandedOver && settled) await db.receiptMailReply.update({ where: { id }, data: { doneAt: new Date() } });
  }
  return counts;
}
