import { Resend } from 'resend';
import { config } from './config';
import { captureSentEmail } from './dev/sentMail';
import { getEmailSenderIdentity } from './emailIdentity';
import { logIntegrationError } from './logger';
import prisma from './prisma';
import { normalizeEmail } from './prismaEmailNormalize';

const resend = config.resendApiKey()
    ? new Resend(config.resendApiKey()!)
    : null;

/**
 * Recipient as stored in IntegrationErrorLog: first character and domain only
 * (`j***@example.org`). Enough to spot a bad domain on System Status without
 * keeping the address itself.
 */
export function maskRecipient(to: string): string {
    return to
        .split(',')
        .map((addr) => addr.trim())
        .map((addr) => {
            const at = addr.lastIndexOf('@');
            return at > 0 ? `${addr[0]}***${addr.slice(at)}` : '***';
        })
        .join(', ');
}

/**
 * Returns a waiter that resolves once the caller's turn comes, starting
 * successive turns at least `minGapMs` apart. Slots are reserved synchronously,
 * so concurrent callers queue in call order.
 */
export function createSendGate(minGapMs: number): () => Promise<void> {
    let nextSlot = 0;
    return async () => {
        const now = Date.now();
        const slot = Math.max(now, nextSlot);
        nextSlot = slot + minGapMs;
        if (slot > now) {
            await new Promise((r) => setTimeout(r, slot - now));
        }
    };
}

/** Resend's API rate limit; the gate is per process. */
export const EMAIL_SENDS_PER_SECOND = 2;
const waitForSendSlot = createSendGate(1000 / EMAIL_SENDS_PER_SECOND);
const RATE_LIMIT_RETRY_MS = 1000;

/** No status (the request never got an answer), 429, or 5xx. */
const isTransient = (statusCode: number | null): boolean => statusCode === null || statusCode === 429 || statusCode >= 500;

/** Stand-in shown on /dev/sent-mail when no sender is configured. */
const UNCONFIGURED_FROM = '(no From configured)';

/** What the provider said to one send. */
export type Delivery =
    | { outcome: "sent"; messageId: string | null }
    /** `transient` when the provider could not be reached, was rate-limited, or answered 5xx: a later try may succeed. */
    | { outcome: "failed"; reason: string; transient?: true }
    /** Resend's 409 concurrent_idempotent_requests: a send under the same key is still being processed. */
    | { outcome: "in_flight" }
    /** Resend's 409 invalid_idempotent_request: the same key arrived with a different body, which is a bug. */
    | { outcome: "body_mismatch"; reason: string }
    /** Not sent: the mail provider reported the address as bounced or a spam complaint. */
    | { outcome: "undeliverable"; reason: string };

/** Why a send to a flagged address is not made; the outbox shows it on a stuck email. */
export const UNDELIVERABLE_REASON =
    "The mail provider reported this address as bounced or marked as spam, so nothing is sent to it until the address is corrected or the flag is cleared on System Status";

/**
 * Whether any address in `to` belongs to a person the mail provider reported as bounced or
 * complained. A failed read sends anyway: the flag stops mail to a dead address, and a missed
 * check costs at most one more bounce.
 */
async function flaggedRecipient(to: string): Promise<boolean> {
    const addresses = to.split(',').map(normalizeEmail).filter(Boolean);
    try {
        const flagged = await prisma.person.findFirst({
            where: { email: { in: addresses }, emailUndeliverableAt: { not: null } },
            select: { id: true },
        });
        return Boolean(flagged);
    } catch (err) {
        console.error(`[Email] Could not read whether ${maskRecipient(to)} is flagged undeliverable; sending anyway:`, err);
        return false;
    }
}

/** Second-level domains reserved for examples (RFC 2606); they accept no mail. */
const RESERVED_DOMAINS = ['example.com', 'example.net', 'example.org'];
/** Top-level domains reserved for testing (RFC 2606, RFC 6761); they accept no mail. */
const RESERVED_TLDS = ['example', 'test', 'invalid', 'localhost'];

/** Whether an address is at a domain reserved for examples or testing, which can never receive mail. */
export function isReservedTestAddress(address: string): boolean {
    const domain = normalizeEmail(address).split('@').pop() ?? '';
    return RESERVED_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`))
        || RESERVED_TLDS.some((tld) => domain === tld || domain.endsWith(`.${tld}`));
}

/** A Reply-To header, in any case, taken out of the other headers. */
export function splitReplyTo(headers: Record<string, string> | undefined): { replyTo: string | undefined; rest: Record<string, string> | undefined } {
    if (!headers) return { replyTo: undefined, rest: undefined };
    const entries = Object.entries(headers);
    const replyTo = entries.find(([name]) => name.toLowerCase() === 'reply-to')?.[1];
    const rest = entries.filter(([name]) => name.toLowerCase() !== 'reply-to');
    return { replyTo, rest: rest.length > 0 ? Object.fromEntries(rest) : undefined };
}

export interface DeliverOptions {
    headers?: Record<string, string>;
    /** Resend's Idempotency-Key; at most 256 characters, the same on every try of one email. */
    idempotencyKey?: string;
    /** Log a failure on System Status > Link Status. Off for an outbox send, whose row is the record. */
    logFailures?: boolean;
}

/**
 * Send an email via Resend and say how it went. Never rejects. An address the mail provider
 * reported as bounced or complained is not sent to, and not logged: System Status lists the flag.
 * Without an API key or a From address nothing is sent: dev captures it at /dev/sent-mail and
 * answers sent, prod answers failed. Dev also captures, never sends, mail with any recipient at
 * a reserved test domain (isReservedTestAddress).
 *
 * The From (and optional Reply-To) come from getEmailSenderIdentity(): the board
 * can override the EMAIL_FROM env value and set a Reply-To in Settings → Email.
 * `headers` go on the message as given, e.g. Auto-Submitted on an automatic reply. A Reply-To among
 * them wins over the general one, and the message carries only that one.
 */
export async function deliverEmail(to: string, rawSubject: string, html: string, opts: DeliverOptions = {}): Promise<Delivery> {
    const { headers, idempotencyKey, logFailures = true } = opts;
    // A subject is one header line, so no newline from any caller may reach the transport.
    const subject = rawSubject.replace(/\s+/g, ' ').trim();
    const logFailure = async (reason: unknown) => {
        if (logFailures) await logIntegrationError('email', reason, { to: maskRecipient(to), subject });
    };

    try {
        if (await flaggedRecipient(to)) {
            console.log(`[Email Skipped] To: ${maskRecipient(to)} is flagged undeliverable | Subject: ${subject}`);
            return { outcome: "undeliverable", reason: UNDELIVERABLE_REASON };
        }
        const { from, replyTo } = await getEmailSenderIdentity();
        // On dev, mail to a seeded test address would only bounce and flag the persona, so it is captured instead.
        const toTestDomain = config.devToolsActive() && to.split(',').some(isReservedTestAddress);

        // Nothing can be delivered without a key, and nothing may be sent without a
        // sender — an unverified From is rejected by Resend for every recipient.
        if (!resend || !from || toTestDomain) {
            const why = !resend ? 'no RESEND_API_KEY' : !from ? 'no From address' : 'test domain';
            console.log(`[Email (${why})] To: ${maskRecipient(to)} | Subject: ${subject}`);
            // Dev/local: capture the email so link/token flows are retrievable at /dev/sent-mail,
            // and report success so gating callers follow the prod happy-path. devToolsActive
            // fails safe to prod, so a prod box that somehow lost its key still fails loud.
            if (config.devToolsActive()) {
                return (await captureSentEmail(from ?? UNCONFIGURED_FROM, to, subject, html))
                    ? { outcome: "sent", messageId: null }
                    : { outcome: "failed", reason: "The email could not be captured" };
            }
            if (!from) {
                const reason = 'No From address configured — set EMAIL_FROM or the From address in Settings → Email.';
                await logFailure(reason);
                return { outcome: "failed", reason };
            }
            return { outcome: "failed", reason: "No RESEND_API_KEY configured" };
        }

        const { replyTo: ownReplyTo, rest: otherHeaders } = splitReplyTo(headers);
        const effectiveReplyTo = ownReplyTo ?? replyTo;
        const message = {
            from,
            to,
            subject,
            html,
            ...(effectiveReplyTo ? { replyTo: effectiveReplyTo } : {}),
            ...(otherHeaders ? { headers: otherHeaders } : {}),
        };
        const send = () => (idempotencyKey ? resend.emails.send(message, { idempotencyKey }) : resend.emails.send(message));
        await waitForSendSlot();
        let { data, error } = await send();
        if (error?.name === 'rate_limit_exceeded') {
            // Resend's rate window is one second: wait it out, then retry once.
            await new Promise((r) => setTimeout(r, RATE_LIMIT_RETRY_MS));
            await waitForSendSlot();
            ({ data, error } = await send());
        }

        if (error?.name === 'concurrent_idempotent_requests') return { outcome: "in_flight" };
        if (error) {
            console.error(`[Email Error] Failed to send to ${maskRecipient(to)}:`, error);
            // Deliberately no `html` in the log context — log-hygiene contract asserted in email.test.ts.
            await logFailure(error.message);
            return error.name === 'invalid_idempotent_request'
                ? { outcome: "body_mismatch", reason: error.message }
                : { outcome: "failed", reason: error.message, ...(isTransient(error.statusCode) && { transient: true }) };
        }

        console.log(`[Email Sent] To: ${maskRecipient(to)} | Subject: ${subject}`);
        return { outcome: "sent", messageId: data?.id ?? null };
    } catch (err) {
        console.error(`[Email Exception] Failed to send to ${maskRecipient(to)}:`, err);
        await logFailure(err).catch(() => undefined);
        return { outcome: "failed", reason: err instanceof Error ? err.message : String(err) };
    }
}
