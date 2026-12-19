import prisma from "@/lib/prisma";
import type { Prisma } from "@/generated/prisma/client";
import { enqueueBoardPaymentException } from "@/lib/membership/boardAlerts";
import { deliverOutbox } from "@/lib/emailOutbox";
import { isPrismaError } from "@/lib/prismaUniqueViolation";
import { isRootClient, type DbClient, type TxClient } from "@/lib/db-client";
import { lockOrgMembershipRows, lockProcessRows } from "@/lib/lockOrder";
import { recordAudit, type AuditActor } from "@/lib/auditActor";

export type PaymentExceptionKind =
    | "PAID_WHILE_BLOCKED"
    | "NO_ITEM"
    | "UNMATCHED_ORDER"
    | "REFUND"
    | "CHARGEBACK"
    | "CANCELLED"
    | "REVERSED_BEFORE_ACTIVATION"
    | "AMOUNT_MISMATCH"
    | "ACTIVE_WITHOUT_PAYMENT"
    | "DISCOUNT_UNAUTHORIZED"
    | "PAYMENT_UNVERIFIABLE"
    | "DENIED_HOUSEHOLD_ACTIVITY"
    | "DUPLICATE_PAYMENT"
    | "UNCLAIMED_SEATS"
    | "MIXED_HOUSEHOLDS"
    | "DUPLICATE_MEMBERSHIP_PAYMENT"
    | "CHECK_FAILED"
    | "CHECK_STOPPED";

type Severity = "WARN" | "CRITICAL";

const CRITICAL_KINDS = new Set<PaymentExceptionKind>(["CHARGEBACK", "CHECK_STOPPED"]);

interface ExceptionRef {
    shopifyOrderId?: string | null;
    processId?: number | null;
    programId?: number | null;
    personId?: number | null;
    severity?: Severity;
    /** What the raiser sees on the order now; a resolved row reopens when it differs from what was stored. */
    evidence?: string;
    /** A person asked for this row to be tracked: reopen it even with no new evidence. */
    reopen?: boolean;
    /** Why the problem was raised, for the Board. Stored as given; it never decides a reopen. */
    reason?: string;
}

/** The board escalation a recorded exception owes, sent once its row has committed. */
export type PaymentExceptionNotice = { kind: PaymentExceptionKind; severity: Severity; exceptionId: number };

/**
 * Upsert a PaymentException, idempotent across daily runs. One row per (kind, order,
 * person). A resolved row on an order reopens only when its stored evidence changes,
 * so seeing the same condition again leaves the Board's resolution alone. A raise with
 * no order is itself a new event (a denial, a Board click) and always reopens, as does
 * a ref with `reopen`. Raises with no order take a lock on their key, opening a
 * transaction when given the root client.
 * Returns the notice owed by a newly-opened, reopened or newly-critical row. Inside a
 * transaction a unique violation is rethrown, since it has aborted the transaction.
 */
export async function recordPaymentException(db: DbClient, kind: PaymentExceptionKind, ref: ExceptionRef): Promise<PaymentExceptionNotice | null> {
    const severity: Severity = ref.severity ?? (CRITICAL_KINDS.has(kind) ? "CRITICAL" : "WARN");
    const orderId = ref.shopifyOrderId ?? null;

    // No unique index covers a row with no order, so concurrent raises of one orderless
    // key serialize on a lock: the second sees the first's row and joins it.
    if (!orderId) {
        if (isRootClient(db)) return db.$transaction((tx) => recordPaymentException(tx, kind, ref));
        await lockOrderlessException(db, kind, ref);
    }

    // Find an existing row for this (kind, order, person). When orderId is null the
    // unique index treats rows as distinct, so fall back to the linked entity.
    const existing = orderId
        ? await db.paymentException.findFirst({ where: { kind, shopifyOrderId: orderId, personId: ref.personId ?? null } })
        : await db.paymentException.findFirst({
              where: { kind, shopifyOrderId: null, processId: ref.processId ?? null, programId: ref.programId ?? null, personId: ref.personId ?? null },
          });

    if (existing) {
        const evidence = ref.evidence ?? existing.evidence;
        const reason = ref.reason ?? existing.reason;
        if (existing.status === "RESOLVED") {
            const changed = !!ref.evidence && !!existing.evidence && isNewEvidence(existing.evidence, ref.evidence);
            if (orderId && !changed && !ref.reopen) {
                // ponytail: a row with no stored evidence adopts the first it sees, so a further
                // refund between its resolution and the next daily pass does not reopen it.
                if (evidence !== existing.evidence) await db.paymentException.update({ where: { id: existing.id }, data: { evidence } });
                return null;
            }
            // Conditional, so of two concurrent raises only one reopens and notifies.
            const { count } = await db.paymentException.updateMany({
                where: { id: existing.id, status: "RESOLVED", evidence: existing.evidence },
                data: { status: "OPEN", severity, evidence, reason, resolvedAt: null, resolvedById: null, resolutionNote: null, detectedAt: new Date() },
            });
            return count > 0 ? { kind, severity, exceptionId: existing.id } : null;
        }
        const escalated = severity === "CRITICAL" && existing.severity !== "CRITICAL";
        if (escalated || evidence !== existing.evidence || reason !== existing.reason) {
            await db.paymentException.update({ where: { id: existing.id }, data: { evidence, reason, ...(escalated ? { severity } : {}) } });
        }
        return escalated ? { kind, severity, exceptionId: existing.id } : null;
    }

    try {
        const created = await db.paymentException.create({
            data: {
                kind,
                severity,
                shopifyOrderId: orderId,
                processId: ref.processId ?? null,
                programId: ref.programId ?? null,
                personId: ref.personId ?? null,
                evidence: ref.evidence ?? null,
                reason: ref.reason ?? null,
            },
        });
        return { kind, severity, exceptionId: created.id };
    } catch (e: unknown) {
        // Unique-index race (two runs, same order) — the other run created it. Safe on the
        // root client; inside a transaction the violation has aborted it, so the caller decides.
        if (isPrismaError(e, "P2002") && isRootClient(db)) return null;
        throw e;
    }
}

const disputeCount = (evidence: string) => Number(/;disputes=(\d+)/.exec(evidence)?.[1] ?? 0);

/** Evidence differs in more than a fall in its dispute count: a won dispute is not a new event. */
function isNewEvidence(stored: string, next: string): boolean {
    const rest = (evidence: string) => evidence.replace(/;disputes=\d+/, "");
    return rest(stored) !== rest(next) || disputeCount(next) > disputeCount(stored);
}

const lockOrderlessException =(tx: TxClient, kind: PaymentExceptionKind, ref: ExceptionRef) =>
    tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('PaymentException'), hashtext(${[kind, ref.processId, ref.programId, ref.personId].map((v) => v ?? "").join("|")}))`;

/**
 * Record a PaymentException and, in the same transaction, the board email it owes (CRITICAL
 * only — see enqueueBoardPaymentException); the email is sent once both have committed.
 */
export async function raisePaymentException(kind: PaymentExceptionKind, ref: ExceptionRef): Promise<void> {
    let emails: number[];
    try {
        emails = await prisma.$transaction(async (tx) => {
            const notice = await recordPaymentException(tx, kind, ref);
            return notice ? enqueueBoardPaymentException(tx, notice.kind, notice.severity, notice.exceptionId) : [];
        });
    } catch (e: unknown) {
        // Unique-index race (two runs, same order): the other run created the row and owes its email.
        if (isPrismaError(e, "P2002")) return;
        throw e;
    }
    await deliverOutbox(emails);
}

/**
 * Record a problem the app has already settled on its own: the row is written for the
 * record and left resolved with a system note, so the Board is not asked to act.
 */
export async function recordSettledPaymentException(kind: PaymentExceptionKind, ref: ExceptionRef & { shopifyOrderId: string }, note: string): Promise<void> {
    await recordPaymentException(prisma, kind, ref);
    await prisma.paymentException.updateMany({
        where: { kind, shopifyOrderId: ref.shopifyOrderId, personId: ref.personId ?? null, status: { not: "RESOLVED" } },
        data: { status: "RESOLVED", resolvedAt: new Date(), resolvedById: null, resolutionNote: note },
    });
}

/** Problems that mean the order's money went back to the payer. */
export const REVERSAL_KINDS: PaymentExceptionKind[] = ["REFUND", "CANCELLED", "CHARGEBACK", "REVERSED_BEFORE_ACTIVATION"];

/** Two-argument advisory-lock class, apart from FACILITY_ADVISORY_CLASS. */
export const ORDER_REVERSAL_ADVISORY_CLASS = 3;

/**
 * Serializes a reversal being recorded on an order with a payment or clearance
 * reading it. OrderReversal's key keeps the reversal once; this lock keeps the
 * order: a reversal is either seen by an activation's check or inserted after
 * that activation commits.
 */
export const lockOrderReversal = (tx: TxClient, shopifyOrderId: string) =>
    tx.$executeRaw`SELECT pg_advisory_xact_lock(${ORDER_REVERSAL_ADVISORY_CLASS}::int, hashtext(${shopifyOrderId}))`;

const RECORD_REVERSAL_ATTEMPTS = 3;

/** Household applications paid on this order: the ones a reversal of it holds. */
export const paidOnOrder = (shopifyOrderId: string): Prisma.OrgMembershipProcessWhereInput =>
    ({ shopifyOrderId, kind: { in: ["INITIAL", "RENEWAL"] }, paidAt: { not: null } });

/**
 * Remember that an order was refunded, cancelled or disputed, once per order, so
 * no later payment or clearance activates a membership on it, and mark each
 * household application paid on it (`paymentReversedAt`). The first kind recorded
 * wins. A row the Board cleared as a won dispute (`clearWonDispute`) stays cleared on
 * a further dispute and blocks again on a refund or cancellation. The only code that
 * inserts OrderReversal.
 * Locks memberships, then applications, then the order: a payment stamped on the
 * order after the applications were read sends the transaction round again. Given an
 * actor, it writes an audit row for each application it marks. Returns the ids it marked.
 */
export async function recordReversal(shopifyOrderId: string, kind: PaymentExceptionKind, actor?: AuditActor): Promise<number[]> {
    for (let attempt = 1; ; attempt++) {
        const recorded = await prisma.$transaction(async (tx) => {
            const paid = await tx.orgMembershipProcess.findMany({ where: paidOnOrder(shopifyOrderId), select: { id: true, orgMembershipId: true } });
            const ids = paid.map((p) => p.id);
            await lockOrgMembershipRows(tx, paid.map((p) => p.orgMembershipId));
            await lockProcessRows(tx, ids);
            await lockOrderReversal(tx, shopifyOrderId);
            const unlocked = await tx.orgMembershipProcess.count({ where: { ...paidOnOrder(shopifyOrderId), id: { notIn: ids } } });
            if (unlocked > 0) return null;
            await tx.orderReversal.createMany({ data: [{ shopifyOrderId, kind }], skipDuplicates: true });
            if (kind !== "CHARGEBACK") {
                await tx.orderReversal.updateMany({ where: { shopifyOrderId, clearedAt: { not: null } }, data: { clearedAt: null, kind, recordedAt: new Date() } });
            }
            const { recordedAt, kind: ledgerKind, clearedAt } = await tx.orderReversal.findUniqueOrThrow({ where: { shopifyOrderId }, select: { recordedAt: true, kind: true, clearedAt: true } });
            if (clearedAt) return [];
            const unmarked = { ...paidOnOrder(shopifyOrderId), id: { in: ids }, paymentReversedAt: null };
            const marked = await tx.orgMembershipProcess.findMany({ where: unmarked, select: { id: true } });
            await tx.orgMembershipProcess.updateMany({ where: unmarked, data: { paymentReversedAt: recordedAt } });
            if (actor) {
                for (const { id } of marked) {
                    await recordAudit(tx, actor, {
                        action: "EDIT",
                        tableName: "OrgMembershipProcess",
                        affectedEntityId: id,
                        oldData: { paymentReversedAt: null },
                        newData: { paymentReversedAt: recordedAt.toISOString(), reversedOrder: shopifyOrderId, reversalKind: ledgerKind },
                    });
                }
            }
            return marked.map((m) => m.id);
        });
        if (recorded) return recorded;
        if (attempt === RECORD_REVERSAL_ATTEMPTS) throw new Error(`Order ${shopifyOrderId} kept gaining payments while its reversal was recorded.`);
    }
}

/**
 * When the reversal ledger recorded this order, or null when it holds no uncleared row. Inside a transaction it
 * takes the order's reversal lock, as `isOrderReversed` does.
 */
export async function orderReversalRecordedAt(tx: TxClient, shopifyOrderId: string | null): Promise<Date | null> {
    if (!shopifyOrderId) return null;
    await lockOrderReversal(tx, shopifyOrderId);
    const row = await tx.orderReversal.findUnique({ where: { shopifyOrderId, clearedAt: null }, select: { recordedAt: true } });
    return row?.recordedAt ?? null;
}

/**
 * True when the order's money went back: an uncleared recorded reversal, or an unresolved
 * reversal problem on it. A refunded order never activates a membership; the
 * Board decides instead. Inside a transaction it takes the order's reversal lock,
 * so a refund recorded concurrently is either seen here or waits for the
 * transaction to commit (and then finds the process by the order id it wrote).
 */
export async function isOrderReversed(db: DbClient, shopifyOrderId: string): Promise<boolean> {
    if (!isRootClient(db)) await lockOrderReversal(db, shopifyOrderId);
    if (await db.orderReversal.findUnique({ where: { shopifyOrderId, clearedAt: null }, select: { shopifyOrderId: true } })) return true;
    const open = await db.paymentException.findFirst({
        where: { shopifyOrderId, kind: { in: REVERSAL_KINDS }, status: { not: "RESOLVED" } },
        select: { id: true },
    });
    return !!open;
}
