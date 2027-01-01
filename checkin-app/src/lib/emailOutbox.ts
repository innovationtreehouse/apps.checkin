import { createHash, randomUUID } from "node:crypto";
import { ServiceError, type StuckItem } from "@checkin/component-kit";
import type { EmailOutboxStatus, Prisma } from "@/generated/prisma/client";
import type { DbClient, TxClient } from "@/lib/db-client";
import { deliverEmail, type Delivery } from "@/lib/emailTransport";
import { renderTemplated } from "@/lib/email-templates/send";
import type { TemplateCtx, TemplateKey } from "@/lib/email-templates/registry";
import { householdLeadAddresses, isEmailList, listLabel, listTarget, type EmailList } from "@/lib/emailRecipients";
import { logger } from "@/lib/logger";
import prisma from "@/lib/prisma";
import { normalizeEmail, sameAddress } from "@/lib/prismaEmailNormalize";

/**
 * The email outbox: every decision-or-money email is a row, written with the decision and sent
 * after it commits under a Resend Idempotency-Key that is stable per address. A first send that fails
 * for a network reason, or has no answer after 15 minutes, gets one automatic retry at the end of the
 * next cron run while the provider still recognises its key. A send that fails otherwise, or fails
 * again, is a stuck item on the Problems list until a person retries or dismisses it.
 */

/** The Problems list's name for the outbox. */
export const OUTBOX_LIBRARY = "email outbox";
export const FAILED_STEP = "failed email";
export const UNCONFIRMED_STEP = "unconfirmed email";

/** A claimed send with no answer this long is unconfirmed. */
export const UNCONFIRMED_AFTER_MS = 15 * 60 * 1000;
/** Resend keeps an idempotency key this long; past it, a resend may deliver a second copy. */
export const DECIDE_AFTER_MS = 24 * 60 * 60 * 1000;
/** The automatic retry goes this long after the first send at most, 15 minutes inside the provider's key window. */
export const AUTO_RETRY_WITHIN_MS = DECIDE_AFTER_MS - 15 * 60 * 1000;
/** The automatic retry waits at least this long after the failure. */
export const AUTO_RETRY_PAUSE_MS = 60 * 1000;
/** An automatic retry whose request would reach the provider this close to the end of its key window is not sent. */
const KEY_WINDOW_MARGIN_MS = 30 * 1000;

const NO_ANSWER = "No answer from the mail provider within 15 minutes; it may or may not have been delivered";
const IN_FLIGHT = "The mail provider was still processing an earlier try";
const DECIDE = "Over a day old: Retry may deliver a second copy, so decide whether it should still go";
const NO_ADDRESS = "The person this email is for has no email address on file";

/** The Problems list's name for each outbox email. */
const LABELS: Partial<Record<TemplateKey, string>> = {
    "membership.reviewNeeded": "Check-review-needed email",
    "membership.paymentOpen": "Payment-open email",
    "membership.paymentOpenExistingCheck": "Payment-open (check on file) email",
    "membership.welcome": "Welcome email",
    "membership.renewed": "Renewal thank-you email",
    "board.paidReject": "Paid-application-blocked email",
    "board.bgSettleStuck": "Stuck-background-check-step email",
    "board.checkRejected": "Check-rejected email",
    "board.checkSplit": "Check-reviewers-disagree email",
    "board.checkRejectedTwice": "Check-rejected-twice email",
    "board.paymentException": "Payment-problem email",
    "board.pendingDigest": "Unpaid-enrollment digest",
    "board.unpaidClaims": "Unpaid-claims email",
    "board.programAgeMisfit": "Program-age-misfit email",
    "board.youthHouseholdLead": "Under-18-lead email",
    "board.notRenewing": "Not-renewing email",
    "board.supervisionMonthly": "Monthly supervision report",
    "program.reservation.changes": "Reservation-changes email",
    "program.reservation.reminder": "Reservation reminder",
    "program.reservation.released": "Reservation-released email",
    "program.reservation.releasedSummary": "Released-reservations summary",
    "program.ongoingNoNextRun": "Ongoing-run-without-next-run email",
    "receipt.rejected": "Receipt-rejected email",
    "receipt.confirmationRequested": "Receipt-confirmation request",
    "receipt.confirmationReminder": "Receipt-confirmation reminder",
    "expense.lineRejected": "Expense-line-rejected email",
    "expense.reimbursementComplete": "Reimbursement-complete email",
    "donation.inKindThanks": "Donor letter",
    "receipt.mailRefused": "Mailed-receipt refusal email",
    "receipt.mailAliasConfirmed": "Receipt-address-confirmed email",
    "receipt.mailAliasRemoved": "Receipt-address-removed email",
    "receipt.mailReplySender": "Mailed-receipt acknowledgement",
    "receipt.mailReplyCredited": "Mailed-receipt acknowledgement",
    "attendance.selfCorrectionFlag": "Attendance-correction flag",
    "trustedAdult.boardReview": "Trusted-adult-review-waiting email",
    "trustedAdult.requestInfo": "Trusted-adult more-information email",
    "trustedAdult.deniedRevoked": "Trusted-adult denied-and-revoked email",
    "trustedAdult.changeNotApproved": "Trusted-adult change-not-approved email",
    "trustedAdult.notApproved": "Trusted-adult not-approved email",
    "trustedAdult.overrideDecided": "Trusted-adult revoked email",
    "trustedAdult.expiring": "Trusted-adult expiry warning",
    "trustedAdult.expired": "Trusted-adult expired email",
    "outreach.opening": "Renewal-opening outreach email",
    "outreach.reminder": "Renewal-reminder outreach email",
    "participant.pendingWarning.day1": "Unpaid-place day-1 warning",
    "participant.pendingWarning.day3": "Unpaid-place day-3 warning",
    "participant.pendingWarning.day6": "Unpaid-place day-6 warning",
    "scholarship.membershipReview": "Membership payment-plan request email",
    "scholarship.programReview": "Program payment-plan request email",
    "scholarship.ackMembership": "Payment-plan request acknowledgement",
    "scholarship.ackProgram": "Payment-plan request acknowledgement",
    "scholarship.ackProgramHoldFailed": "Payment-plan request acknowledgement",
    "shopify.error": "Shopify store-write failure alert",
    "finance.receiptMailCeiling": "Mailed-receipt intake paused alert",
    "finance.receiptMailSenderCap": "Mailed-receipt sender cap alert",
    "finance.receiptMailAgeing": "Mailed-receipt ageing alert",
    "finance.expensePaymentAccount": "Expense payment-account alert",
    "finance.expenseSweepIncomplete": "Expense orphan-check alert",
    "finance.donationDepositHandOver": "Donation deposit hand-over alert",
    "finance.inKindSweepIncomplete": "In-kind orphan-check alert",
    "finance.incomePostCap": "Income posting-cap alert",
    "finance.incomeBucketUnusable": "Income bucket alert",
    "finance.incomeSweepIncomplete": "Income orphan-check alert",
    "finance.bucketClassUnusable": "Budget bucket Class alert",
    "role.granted": "Role-granted email",
    "role.revoked": "Role-removed email",
    "tool.certifierAdded": "Tool-certifier email",
    "tool.certifierRemoved": "Tool-certifier-removed email",
    "program.assignment": "Program-created email",
    "program.leaderAssigned": "Program-leader email",
    "program.leaderRemoved": "Program-leader-removed email",
    "program.coreVolunteerAdded": "Core-volunteer email",
    "program.coreVolunteerRemoved": "Core-volunteer-removed email",
    "finance.bucketApproverAdded": "Bucket-approver email",
    "finance.bucketApproverRemoved": "Bucket-approver-removed email",
};

const label = (key: TemplateKey): string => LABELS[key] ?? `"${key}" email`;

/** A row waiting for its automatic retry, which is not yet stuck. */
const awaitingRetry = (now: Date): Prisma.EmailOutboxWhereInput => ({ status: { in: ["FAILED", "UNCONFIRMED"] }, autoRetryBy: { gt: now } });

/** A stuck row: failed, unconfirmed, or a send claimed `UNCONFIRMED_AFTER_MS` ago with no answer, and not awaiting its automatic retry. */
function stuckWhere(now: Date): Prisma.EmailOutboxWhereInput {
    return {
        AND: [
            {
                OR: [
                    { status: { in: ["FAILED", "UNCONFIRMED"] } },
                    { status: "PENDING", claimedAt: { lt: new Date(now.getTime() - UNCONFIRMED_AFTER_MS) } },
                ],
            },
            { OR: [{ autoRetryBy: null }, { autoRetryBy: { lte: now } }] },
        ],
    };
}

/** The deadline for the automatic retry of a first send claimed at `claimedAt`; null when the send was not the first. */
const autoRetryByFor = (attempts: number, claimedAt: Date): Date | null =>
    attempts === 1 ? new Date(claimedAt.getTime() + AUTO_RETRY_WITHIN_MS) : null;

/** When a send claimed at `claimedAt` became unconfirmed. */
const unconfirmedAt = (claimedAt: Date): Date => new Date(claimedAt.getTime() + UNCONFIRMED_AFTER_MS);

/** Whether the provider's key for a first send claimed at `autoRetryBy - AUTO_RETRY_WITHIN_MS` is too near expiry at `now` to retry under it. */
const keyWindowClosed = (autoRetryBy: Date, now: Date): boolean =>
    now.getTime() >= autoRetryBy.getTime() - AUTO_RETRY_WITHIN_MS + DECIDE_AFTER_MS - KEY_WINDOW_MARGIN_MS;

/** An automatic retry's row as it stood before the claim. */
type AutoRetry = { status: EmailOutboxStatus; autoRetryBy: Date };

type Row = { recipient: string; subject: string; html: string; headers: Prisma.JsonValue; idempotencyKey: string; firstFailedAt: Date | null; attempts: number };

/**
 * Resend's Idempotency-Key for a row sent to `recipient`: the same on every try to that address, and
 * never one a send to another address used, so a readdressed email is not refused as a changed body.
 */
export function providerKey(idempotencyKey: string, recipient: string): string {
    return `outbox-${createHash("sha256").update(`${idempotencyKey}\n${recipient}`).digest("hex")}`;
}

/** The stored headers as the transport takes them; anything not a string map is sent without. */
function headersOf(stored: Prisma.JsonValue): Record<string, string> | undefined {
    if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return undefined;
    const entries = Object.entries(stored).filter((e): e is [string, string] => typeof e[1] === "string");
    return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/**
 * Renders the email `key` for `to` and writes it to the outbox through `db`, so in the caller's
 * transaction it commits or rolls back with the decision. Send it with `deliverOutbox` after commit.
 * `about` names it on the Problems list.
 */
export async function enqueueTemplated<K extends TemplateKey>(db: DbClient, key: K, to: string, ctx: TemplateCtx<K>, about: string): Promise<number> {
    return writeRow(db, key, ctx, { recipient: to, about });
}

async function writeRow<K extends TemplateKey>(
    db: DbClient,
    key: K,
    ctx: TemplateCtx<K>,
    fields: Pick<Prisma.EmailOutboxUncheckedCreateInput, "recipient" | "about" | "list" | "recipientPersonId" | "status" | "firstFailedAt" | "failureReason">,
    idempotencyKey?: string,
): Promise<number> {
    const { subject, html } = await renderTemplated(db, key, ctx);
    const data: Prisma.EmailOutboxUncheckedCreateInput = { templateKey: key, subject, html, idempotencyKey: idempotencyKey ?? `outbox-${randomUUID()}`, ...fields };
    if (!idempotencyKey) return (await db.emailOutbox.create({ data, select: { id: true } })).id;
    await db.emailOutbox.createMany({ data: [data], skipDuplicates: true });
    return (await db.emailOutbox.findUniqueOrThrow({ where: { idempotencyKey }, select: { id: true } })).id;
}

/**
 * Writes the email `key` to a role list through `db`. While the list is unset or bounced the row
 * is written failed, so it is a stuck item; its Retry reads the address again. A row already under
 * `idempotencyKey` is kept as it is.
 */
export async function enqueueToList<K extends TemplateKey>(db: DbClient, list: EmailList, key: K, ctx: TemplateCtx<K>, idempotencyKey?: string): Promise<number> {
    const target = await listTarget(list, db);
    const about = `${label(key)} to the ${listLabel(list)}`;
    if (target.to !== null) return writeRow(db, key, ctx, { recipient: target.to, about, list }, idempotencyKey);
    return writeRow(db, key, ctx, {
        recipient: "", about, list,
        status: "FAILED", firstFailedAt: new Date(), failureReason: target.reason,
    }, idempotencyKey);
}

/** An email to one person about one change, under a key that names the change. */
export interface PersonNotice<K extends TemplateKey> {
    personId: number;
    key: K;
    /** The template values, given the person's name. */
    ctx: (name: string) => TemplateCtx<K>;
    /** The change, as the Problems list names it, e.g. "Board member granted". */
    change: string;
    idempotencyKey: string;
}

/**
 * Writes `notice` for the person through `db`; each send and Retry reads their address as it is
 * then. With no address on file the row is written failed, so it is a stuck item naming the person
 * and the change, which Retry sends once they have one; a bounced address fails at send. A row
 * already under the key is kept as it is.
 */
export async function enqueueToPerson<K extends TemplateKey>(db: DbClient, notice: PersonNotice<K>): Promise<number> {
    const person = await db.person.findUnique({ where: { id: notice.personId }, select: { name: true, email: true } });
    const name = person?.name?.trim() ?? "";
    const about = `${label(notice.key)} to ${name || `person #${notice.personId}`}: ${notice.change}`;
    const ctx = notice.ctx(name);
    const recipientPersonId = notice.personId;
    if (person?.email) return writeRow(db, notice.key, ctx, { recipient: person.email, about, recipientPersonId }, notice.idempotencyKey);
    return writeRow(db, notice.key, ctx, {
        recipient: "", about, recipientPersonId,
        status: "FAILED", firstFailedAt: new Date(), failureReason: NO_ADDRESS,
    }, notice.idempotencyKey);
}

/** Writes the email `key` once per lead of the household through `db`. */
export async function enqueueToHouseholdLeads<K extends TemplateKey>(db: DbClient, householdId: number, key: K, ctx: TemplateCtx<K>): Promise<number[]> {
    const [addresses, household] = await Promise.all([
        householdLeadAddresses(householdId, db),
        db.household.findUnique({ where: { id: householdId }, select: { name: true } }),
    ]);
    return enqueueToEach(db, addresses, key, ctx, `the ${household?.name ?? `#${householdId}`} household leads`);
}

/**
 * Writes the email `key` once per address through `db`; `whom` follows its name on the Problems list.
 * With `idempotencyKey`, an address that already has a row under it gets no second one.
 */
export async function enqueueToEach<K extends TemplateKey>(db: DbClient, addresses: readonly string[], key: K, ctx: TemplateCtx<K>, whom: string, idempotencyKey?: string): Promise<number[]> {
    const about = `${label(key)} to ${whom}`;
    const ids: number[] = [];
    for (const to of addresses) {
        const perAddress = idempotencyKey && `${idempotencyKey}:${createHash("sha256").update(to.toLowerCase()).digest("hex").slice(0, 16)}`;
        ids.push(await writeRow(db, key, ctx, { recipient: to, about }, perAddress || undefined));
    }
    return ids;
}

/**
 * Records what the provider said to the send claimed at `claim`. With `armRetry`, a first send that
 * got no answer or failed for a network reason waits for its automatic retry.
 */
async function record(id: number, row: Row, claim: Date, delivery: Delivery, armRetry: boolean): Promise<void> {
    const autoRetryBy = armRetry ? autoRetryByFor(row.attempts, claim) : null;
    switch (delivery.outcome) {
        case "sent":
            // A late answer still records the truth, whatever the row was marked meanwhile.
            await prisma.emailOutbox.update({
                where: { id },
                data: { status: "SENT", recipient: row.recipient, sentAt: new Date(), providerMessageId: delivery.messageId, claimedAt: null, failureReason: null, autoRetryBy: null },
            });
            return;
        case "in_flight":
            await prisma.emailOutbox.updateMany({
                where: { id, claimedAt: claim },
                data: { status: "UNCONFIRMED", claimedAt: null, failureReason: IN_FLIGHT, firstFailedAt: row.firstFailedAt ?? new Date(), autoRetryBy },
            });
            return;
        case "body_mismatch":
            logger.error(`[email outbox] Resend refused row ${id}: its idempotency key was reused with a different body`);
        // falls through: the row is stuck as failed
        case "undeliverable":
        case "failed":
            await prisma.emailOutbox.updateMany({
                where: { id, claimedAt: claim },
                data: {
                    status: "FAILED", claimedAt: null, failureReason: delivery.reason, firstFailedAt: row.firstFailedAt ?? new Date(),
                    autoRetryBy: delivery.outcome === "failed" && delivery.transient ? autoRetryBy : null,
                },
            });
    }
}

type Target = { to: string } | { to: null; reason: string };

/**
 * Where a row goes now: a role list's current address, the current address of the person it is
 * for, or its stored recipient. A person no longer on file leaves the stored recipient.
 */
async function currentTarget(row: { recipient: string; list: string | null; recipientPersonId: number | null }): Promise<Target> {
    if (row.list && isEmailList(row.list)) return listTarget(row.list);
    let to = row.recipient;
    if (row.recipientPersonId) {
        const person = await prisma.person.findUnique({ where: { id: row.recipientPersonId }, select: { email: true } });
        if (person) to = person.email ?? "";
    }
    return to ? { to } : { to: null, reason: NO_ADDRESS };
}

/**
 * Claims the row where `where` still matches it, sends it, and records the answer; null when another
 * send holds it. `armRetry` lets a first send's network failure wait for the automatic retry. An
 * `autoRetry` whose provider key is near expiry when the request would go is released unsent, stuck
 * with no automatic retry, and null. A role list's row goes to the list's address as it is now, and
 * is stuck with the reason while the list is unset or marked bounced; a person's row goes to their
 * address as it is now.
 */
async function claimAndSend(id: number, where: Prisma.EmailOutboxWhereInput, armRetry: boolean, autoRetry?: AutoRetry): Promise<Delivery["outcome"] | null> {
    const claim = new Date();
    const { count } = await prisma.emailOutbox.updateMany({
        where: { AND: [{ id }, where] },
        data: { status: "PENDING", claimedAt: claim, attempts: { increment: 1 }, autoRetryBy: null },
    });
    if (count === 0) return null;
    const row = await prisma.emailOutbox.findUniqueOrThrow({
        where: { id },
        select: { recipient: true, list: true, recipientPersonId: true, subject: true, html: true, headers: true, idempotencyKey: true, firstFailedAt: true, attempts: true },
    });
    const target = await currentTarget(row);
    if (autoRetry && keyWindowClosed(autoRetry.autoRetryBy, new Date())) {
        await prisma.emailOutbox.updateMany({
            where: { id, claimedAt: claim },
            data: { status: autoRetry.status, claimedAt: null, attempts: { increment: -1 }, autoRetryBy: null },
        });
        return null;
    }
    if (target.to !== null && target.to !== row.recipient) await prisma.emailOutbox.update({ where: { id }, data: { recipient: target.to } });
    const delivery: Delivery = target.to === null
        ? { outcome: "undeliverable", reason: target.reason }
        : await deliverEmail(target.to, row.subject, row.html, {
            headers: headersOf(row.headers),
            idempotencyKey: providerKey(row.idempotencyKey, target.to),
            logFailures: false,
        });
    await record(id, { ...row, recipient: target.to ?? row.recipient }, claim, delivery, armRetry);
    return delivery.outcome;
}

/**
 * Sends each pending, unclaimed row once, in turn, after the transaction that wrote it has committed;
 * the transport paces them to the provider's rate. A row another send already took is skipped.
 * Never rejects: a failure is recorded on its row.
 */
export async function deliverOutbox(ids: readonly number[]): Promise<void> {
    for (const id of ids) {
        try {
            await claimAndSend(id, { status: "PENDING", claimedAt: null }, true);
        } catch (err) {
            logger.error(`[email outbox] could not send row ${id}:`, err);
        }
    }
}

/**
 * Deletes the rows no send has claimed yet, for an email a later step has replaced. A row a send
 * already took is left to finish.
 */
export async function withdrawOutbox(ids: readonly number[]): Promise<void> {
    if (ids.length === 0) return;
    await prisma.emailOutbox.deleteMany({ where: { id: { in: [...ids] }, status: "PENDING", claimedAt: null } });
}

/** An email under a key its caller fixes: the email, who it is for, and the key that makes a second write a no-op. */
export interface KeyedEmail<K extends TemplateKey> {
    key: K;
    to: string;
    ctx: TemplateCtx<K>;
    /** Follows the email's name on the Problems list, e.g. "to the uploader of receipt r1". */
    about: string;
    /** Fixed per email by the library, at most 256 characters; Resend's Idempotency-Key is derived from it and the address. */
    idempotencyKey: string;
    headers?: Record<string, string>;
    /** Fixed text after the editable body. */
    appendix?: string;
}

/**
 * Writes an email a library hands over from its own database, then sends it. The library cannot
 * share the outbox's transaction, so it hands over after its own commit and again until it has
 * recorded the hand-over; a row already under `idempotencyKey` is kept as it is, so a repeat writes
 * nothing and sends only a row still pending. Rejects only when the row could not be written.
 */
export async function postKeyed<K extends TemplateKey>(email: KeyedEmail<K>): Promise<void> {
    await deliverOutbox([await enqueueKeyed(prisma, email)]);
}

/**
 * Writes an email under the key its caller fixes, through `db`, and returns the row's id; send it
 * with `deliverOutbox` after commit. A row already under `idempotencyKey` is kept as it is.
 */
export async function enqueueKeyed<K extends TemplateKey>(db: DbClient, email: KeyedEmail<K>): Promise<number> {
    const { subject, html } = await renderTemplated(db, email.key, email.ctx, email.appendix);
    const data: Prisma.EmailOutboxCreateManyInput = {
        templateKey: email.key,
        recipient: email.to,
        about: `${label(email.key)} ${email.about}`,
        subject,
        html,
        ...(email.headers && { headers: email.headers }),
        idempotencyKey: email.idempotencyKey,
    };
    await db.emailOutbox.createMany({ data: [data], skipDuplicates: true });
    const row = await db.emailOutbox.findUniqueOrThrow({ where: { idempotencyKey: email.idempotencyKey }, select: { id: true } });
    return row.id;
}

/** What a person sees of an outbox email: still sending, sent, stuck on the Problems list, or dismissed there. */
export type OutboxState = "sending" | "sent" | "stuck" | "dismissed";

/** The state of the row under each of `keys`; a key with no row is left out. */
export async function outboxStatesByKey(keys: readonly string[], now = new Date()): Promise<Map<string, OutboxState>> {
    const states = new Map<string, OutboxState>();
    if (keys.length === 0) return states;
    const rows = await prisma.emailOutbox.findMany({
        where: { idempotencyKey: { in: [...keys] } },
        select: { idempotencyKey: true, status: true, claimedAt: true, autoRetryBy: true },
    });
    const staleBefore = now.getTime() - UNCONFIRMED_AFTER_MS;
    for (const r of rows) {
        const state: OutboxState =
            r.status === "SENT" ? "sent"
            : r.status === "DISMISSED" ? "dismissed"
            : r.status === "PENDING" && !(r.claimedAt && r.claimedAt.getTime() < staleBefore) ? "sending"
            : r.autoRetryBy && r.autoRetryBy.getTime() > now.getTime() ? "sending"
            : "stuck";
        states.set(r.idempotencyKey, state);
    }
    return states;
}

/**
 * Writes the alert `key` to a role list and sends it. It resolves once the row is written, so the
 * caller may record the alert as raised: from then a failed send is the outbox's stuck item.
 * Rejects only when the row could not be written. A row already under `idempotencyKey` is kept as
 * it is, so a repeat writes nothing and sends only a row still pending.
 */
export async function postToList<K extends TemplateKey>(list: EmailList, key: K, ctx: TemplateCtx<K>, idempotencyKey?: string): Promise<void> {
    await deliverOutbox([await enqueueToList(prisma, list, key, ctx, idempotencyKey)]);
}

/** Writes the email `key` to a role list and sends it. Never rejects. */
export async function emailListDecision<K extends TemplateKey>(list: EmailList, key: K, ctx: TemplateCtx<K>): Promise<void> {
    try {
        await deliverOutbox([await enqueueToList(prisma, list, key, ctx)]);
    } catch (err) {
        logger.error(`[email outbox] could not write ${key} to the ${list} list:`, err);
    }
}

/**
 * The scheduled pass: marks each send claimed `UNCONFIRMED_AFTER_MS` ago with no answer as
 * unconfirmed, gives each first send that failed for a network reason or got no answer its one
 * automatic retry, then sends the pending rows no after-commit send took. A retry that fails
 * again is stuck.
 */
export async function sweepEmailOutbox(now = new Date()): Promise<{ unconfirmed: number; retried: number; sent: number; failed: number }> {
    const stale = await prisma.emailOutbox.findMany({
        where: { status: "PENDING", claimedAt: { lt: new Date(now.getTime() - UNCONFIRMED_AFTER_MS) } },
        select: { id: true, claimedAt: true, firstFailedAt: true, attempts: true },
    });
    let unconfirmed = 0;
    for (const row of stale) {
        if (!row.claimedAt) continue;
        const { count } = await prisma.emailOutbox.updateMany({
            where: { id: row.id, status: "PENDING", claimedAt: row.claimedAt },
            data: {
                status: "UNCONFIRMED", claimedAt: null, failureReason: NO_ANSWER, firstFailedAt: row.firstFailedAt ?? unconfirmedAt(row.claimedAt),
                autoRetryBy: autoRetryByFor(row.attempts, row.claimedAt),
            },
        });
        unconfirmed += count;
    }

    const retried = await retryDue(now);

    const missed = await prisma.emailOutbox.findMany({ where: { status: "PENDING", claimedAt: null }, select: { id: true }, orderBy: { id: "asc" } });
    await deliverOutbox(missed.map((r) => r.id));
    const outcomes = await prisma.emailOutbox.findMany({ where: { id: { in: missed.map((r) => r.id) } }, select: { status: true } });
    return {
        unconfirmed,
        retried,
        sent: outcomes.filter((o) => o.status === "SENT").length,
        failed: outcomes.filter((o) => o.status !== "SENT").length,
    };
}

/** Sends the automatic retry of each row whose pause has passed at `now`; returns how many it sent. */
async function retryDue(now: Date): Promise<number> {
    const due = await prisma.emailOutbox.findMany({
        where: { AND: [awaitingRetry(now), { firstFailedAt: { lte: new Date(now.getTime() - AUTO_RETRY_PAUSE_MS) } }] },
        select: { id: true, status: true, autoRetryBy: true },
        orderBy: { id: "asc" },
    });
    let retried = 0;
    for (const { id, status, autoRetryBy } of due) {
        if (!autoRetryBy) continue;
        try {
            const unchanged = { AND: [awaitingRetry(new Date()), { status, autoRetryBy }] };
            if ((await claimAndSend(id, unchanged, false, { status, autoRetryBy })) !== null) retried++;
        } catch (err) {
            logger.error(`[email outbox] could not retry row ${id}:`, err);
        }
    }
    return retried;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The end of every cron run: waits out the pause of the latest failure still awaiting its
 * automatic retry, at most `AUTO_RETRY_PAUSE_MS`, then sends every retry that is due, so a send
 * that failed during the run is retried in the same run. Never rejects.
 */
export async function retryDueEmails(wait: (ms: number) => Promise<void> = sleep): Promise<number> {
    try {
        const now = new Date();
        const latest = await prisma.emailOutbox.findFirst({
            where: { AND: [awaitingRetry(now), { firstFailedAt: { gt: new Date(now.getTime() - AUTO_RETRY_PAUSE_MS) } }] },
            select: { firstFailedAt: true },
            orderBy: { firstFailedAt: "desc" },
        });
        if (latest?.firstFailedAt) await wait(latest.firstFailedAt.getTime() + AUTO_RETRY_PAUSE_MS - now.getTime());
        return await retryDue(new Date());
    } catch (err) {
        logger.error("[email outbox] the automatic retries could not run:", err);
        return 0;
    }
}

/** A stuck item with the line the Problems page shows under it. */
export interface OutboxStuckItem extends StuckItem {
    detail: string;
}

/** Every failed or unconfirmed email, timed by its first failure, with what it is and why it is stuck. */
export async function outboxStuckItems(now = new Date()): Promise<OutboxStuckItem[]> {
    const rows = await prisma.emailOutbox.findMany({
        where: stuckWhere(now),
        select: { id: true, status: true, about: true, failureReason: true, firstFailedAt: true, claimedAt: true, createdAt: true },
        orderBy: { id: "asc" },
    });
    return rows.flatMap((r) => {
        const failedAt = r.firstFailedAt ?? (r.claimedAt ? unconfirmedAt(r.claimedAt) : null);
        if (!failedAt) return [];
        const failed = r.status === "FAILED";
        const reason = r.status === "PENDING" ? NO_ANSWER : r.failureReason ?? NO_ANSWER;
        const old = now.getTime() - r.createdAt.getTime() > DECIDE_AFTER_MS;
        return [{
            id: String(r.id),
            step: failed ? FAILED_STEP : UNCONFIRMED_STEP,
            href: null,
            failedAt,
            detail: [r.about, reason, ...(old ? [DECIDE] : [])].join(". "),
        }];
    });
}

const rowId = (id: string): number => {
    const n = Number(id);
    if (!Number.isSafeInteger(n) || n <= 0) throw new ServiceError(404, "No such email on the Problems list");
    return n;
};

const isOutboxStep = (step: string): boolean => step === FAILED_STEP || step === UNCONFIRMED_STEP;

/**
 * Resends one stuck email once, the stored copy under its own idempotency key; past a day that may
 * deliver a second copy, which the Problems list warns of. 404 when it is not stuck, 409 when the
 * send fails again or is still unanswered, or its list is still unset or bounced, or its person
 * still has no address. A role list's or a person's email goes to their address as it is now.
 */
export async function retryOutboxEmail({ id, step }: { id: string; step: string }, now = new Date()): Promise<void> {
    if (!isOutboxStep(step)) throw new ServiceError(404, "No such email on the Problems list");
    const outboxId = rowId(id);
    const row = await prisma.emailOutbox.findFirst({ where: { AND: [{ id: outboxId }, stuckWhere(now)] }, select: { recipient: true, list: true, recipientPersonId: true } });
    if (!row) throw new ServiceError(404, "No such email on the Problems list");
    if (row.list && !isEmailList(row.list)) throw new ServiceError(409, "The list this email is for is not a list on Settings → Email");
    const target = await currentTarget(row);
    if (target.to === null) throw new ServiceError(409, target.reason);
    const outcome = await claimAndSend(outboxId, stuckWhere(now), false);
    if (outcome === null) throw new ServiceError(404, "No such email on the Problems list");
    if (outcome !== "sent") throw new ServiceError(409, "The email did not send; it stays on the Problems list");
}

/**
 * Points a person's unsent, stuck and in-flight emails at their `prior` address to their `next` one,
 * in the transaction that changes the address, so every later try sends to the address they have now.
 * A send in flight goes out to the address it read; if it fails, its retry sends to `next`. When
 * `next` is empty those emails are stuck with nothing to send to. Nothing changes when `prior` is
 * empty or the two are the same address.
 */
export async function readdressUnsentEmails(db: DbClient, prior: string | null | undefined, next: string | null | undefined): Promise<void> {
    const from = normalizeEmail(prior ?? "");
    const to = normalizeEmail(next ?? "");
    if (!from || from === to) return;
    const where: Prisma.EmailOutboxWhereInput = { recipient: sameAddress(from), list: null, status: { in: ["PENDING", "FAILED", "UNCONFIRMED"] } };
    if (to) {
        await db.emailOutbox.updateMany({ where, data: { recipient: to } });
        return;
    }
    await db.emailOutbox.updateMany({ where: { ...where, firstFailedAt: null }, data: { firstFailedAt: new Date() } });
    await db.emailOutbox.updateMany({ where, data: { recipient: "", status: "FAILED", claimedAt: null, autoRetryBy: null, failureReason: NO_ADDRESS } });
}

/** Marks one stuck email dismissed, in the transaction that records the dismissal. */
export async function dismissOutboxEmail(tx: TxClient, { id, step }: { id: string; step: string }, now = new Date()): Promise<void> {
    if (!isOutboxStep(step)) return;
    await tx.emailOutbox.updateMany({
        where: { AND: [{ id: rowId(id) }, stuckWhere(now)] },
        data: { status: "DISMISSED", dismissedAt: now, claimedAt: null },
    });
}
