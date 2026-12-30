/**
 * The acknowledgement a mailed receipt gets: to its sender, and to the person it is credited
 * to when that is someone else, who can say "not me" by discarding it and replying. The sender
 * is also told which of the message's files were refused and why.
 */
import { noticeMessageId, type MailAcknowledgement, type MailRefusal, type MailRefusalReason } from "@checkin/receipt";
import { postKeyed } from "@/lib/emailOutbox";
import { config } from "@/lib/config";

const REFUSAL_TEXT: Record<MailRefusalReason, string> = {
  too_large: "it is over the 10 MB limit",
  wrong_type: "it is not a PDF, an image (JPEG, PNG, GIF, WebP) or a text file, or its contents do not match its type",
  empty: "the file is empty",
  forwarded: "it is an email attached as a file, which we do not open. Forward the receipt itself instead",
  ceiling: "our receipt queue is full. Please send it again in a few days",
  sender_cap: "you have too many receipts waiting to be processed. Send more once those are done",
  no_receipt: "We found no receipt file or receipt text in it",
  no_amount: "We found text in it but no amount, so we did not take it as a receipt",
  lost: "we lost our copy of it before we could read it. Please send it again, or upload it",
};

/** Fixed text for a message whose stored copy expired with files never read; it asks nothing of the sender. */
const UNPROCESSED_TEXT = "Some attachments in this email weren't processed; finance has been notified.";

/** RFC 3834: marks our mail as automatic, so a well-behaved responder never answers it. */
const AUTO_REPLY_HEADERS = { "Auto-Submitted": "auto-replied" };

const day = (d: Date) => d.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });

/** Fixed text outside the editable templates, listing each receipt when a copy names several. */
function receiptsText(ack: MailAcknowledgement): string | undefined {
  if (!ack.mine || ack.receiptIds.length < 2) return undefined;
  const links = ack.receiptIds.map((id) => `${config.baseUrl()}/receipts/${encodeURIComponent(id)}`);
  return `This email made ${ack.receiptIds.length} receipts:\n${links.join("\n")}`;
}

/** Why one file was refused; a reason this instance does not know, stored by a newer one, reads as unreadable rather than "undefined". */
function refusalReason(r: MailRefusal): string {
  if (r.reason === "sender_cap" && r.waiting !== undefined) {
    return `you have ${r.waiting} receipts waiting to be processed. Send more once those are done`;
  }
  return REFUSAL_TEXT[r.reason] ?? REFUSAL_TEXT.wrong_type;
}

/** Fixed text outside the editable templates, so a Board edit can never drop what was refused. */
function refusedText(ack: MailAcknowledgement): string | undefined {
  if (ack.refused.length === 0) return undefined;
  const whole = ack.refused.find((r) => r.reason === "no_receipt" || r.reason === "no_amount");
  if (whole) {
    return `${REFUSAL_TEXT[whole.reason]}. To send a receipt, send a new email with the receipt attached as a PDF or image file, or with its total (such as $40.00) in the text, or upload it at ${config.baseUrl()}/receipts/upload.`;
  }
  const lines = ack.refused.map((r) => `${r.file}: ${refusalReason(r)}`);
  return `We could not accept these files from your email of ${day(ack.receivedAt)}:\n${lines.join("\n")}`;
}

/**
 * Hands one acknowledgement or refusal notice to the email outbox under `idempotencyKey`, which sends
 * it. Never mails the receipt mailbox itself, so intake never reads its own reply. Rejects when the
 * write failed, so the library hands it over again.
 */
export async function postMailReply(ack: MailAcknowledgement, mailboxAddress: string | undefined, idempotencyKey: string): Promise<void> {
  if (mailboxAddress && ack.to.toLowerCase() === mailboxAddress.toLowerCase()) return;
  const headers = mailboxAddress ? { ...AUTO_REPLY_HEADERS, "Message-ID": noticeMessageId(ack.noticeId, mailboxAddress) } : AUTO_REPLY_HEADERS;
  const when = day(ack.receivedAt);
  const appendix = [receiptsText(ack), refusedText(ack), ack.unprocessed ? UNPROCESSED_TEXT : undefined].filter(Boolean).join("\n\n") || undefined;
  const common = { to: ack.to, headers, appendix, idempotencyKey, about: `for the email received ${when}` };
  if (ack.receiptIds.length === 0) return postKeyed({ ...common, key: "receipt.mailRefused", ctx: { when } });
  if (!ack.mine) {
    return postKeyed({ ...common, key: "receipt.mailReplySender", ctx: { when, creditedName: ack.creditedName || "a Treehouse member" } });
  }
  return postKeyed({
    ...common,
    key: "receipt.mailReplyCredited",
    ctx: {
      creditedName: ack.creditedName ?? "",
      from: ack.to.toLowerCase() === ack.senderAddress ? "you emailed" : `emailed from ${ack.senderAddress}`,
      when,
      actionLink: ack.receiptIds.length === 1 ? `${config.baseUrl()}/receipts/${encodeURIComponent(ack.receiptIds[0])}` : `${config.baseUrl()}/receipts`,
    },
  });
}
