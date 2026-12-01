import prisma from "@/lib/prisma";
import { notifyBoardPaymentException } from "@/lib/membership/boardAlerts";
import { isPrismaError } from "@/lib/prismaUniqueViolation";
import { systemActor } from "@/lib/auditActor";
import { isRootClient, type DbClient, type TxClient } from "@/lib/db-client";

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
}

/** The board escalation a recorded exception owes, sent once its row has committed. */
export type PaymentExceptionNotice = { kind: PaymentExceptionKind; severity: Severity; exceptionId: number };

/**
 * Upsert a PaymentException, idempotent across daily runs. One row per (kind, order,
 * person). A resolved row on an order reopens only when its stored evidence changes,
 * so seeing the same condition again leaves the Board's resolution alone. A raise with
 * no order is itself a new event (a denial, a Board click) and always reopens, as does
 * a ref with `reopen`.
 * Returns the notice owed by a newly-opened, reopened or newly-critical row. Inside a
 * transaction a unique violation is rethrown, since it has aborted the transaction.
 */
export async function recordPaymentException(db: DbClient, kind: PaymentExceptionKind, ref: ExceptionRef): Promise<PaymentExceptionNotice | null> {
    const severity: Severity = ref.severity ?? (CRITICAL_KINDS.has(kind) ? "CRITICAL" : "WARN");
    const orderId = ref.shopifyOrderId ?? null;

    // Find an existing row for this (kind, order, person). When orderId is null the
    // unique index treats rows as distinct, so fall back to the linked entity.
    const existing = orderId
        ? await db.paymentException.findFirst({ where: { kind, shopifyOrderId: orderId, personId: ref.personId ?? null } })
        : await db.paymentException.findFirst({
              where: { kind, shopifyOrderId: null, processId: ref.processId ?? null, programId: ref.programId ?? null, personId: ref.personId ?? null },
          });

    if (existing) {
        const evidence = ref.evidence ?? existing.evidence;
        if (existing.status === "RESOLVED") {
            const changed = !!ref.evidence && !!existing.evidence && ref.evidence !== existing.evidence;
            if (orderId && !changed && !ref.reopen) {
                // ponytail: a row with no stored evidence adopts the first it sees, so a further
                // refund between its resolution and the next daily pass does not reopen it.
                if (evidence !== existing.evidence) await db.paymentException.update({ where: { id: existing.id }, data: { evidence } });
                return null;
            }
            // Conditional, so of two concurrent raises only one reopens and notifies.
            const { count } = await db.paymentException.updateMany({
                where: { id: existing.id, status: "RESOLVED", evidence: existing.evidence },
                data: { status: "OPEN", severity, evidence, resolvedAt: null, resolvedById: null, resolutionNote: null, detectedAt: new Date() },
            });
            return count > 0 ? { kind, severity, exceptionId: existing.id } : null;
        }
        const escalated = severity === "CRITICAL" && existing.severity !== "CRITICAL";
        if (escalated || evidence !== existing.evidence) {
            await db.paymentException.update({ where: { id: existing.id }, data: { evidence, ...(escalated ? { severity } : {}) } });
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

/**
 * Record a PaymentException and escalate it to the board (CRITICAL emails immediately;
 * WARN is surfaced on the dashboard + red-dot only — see notifyBoardPaymentException).
 */
export async function raisePaymentException(kind: PaymentExceptionKind, ref: ExceptionRef): Promise<void> {
    const notice = await recordPaymentException(prisma, kind, ref);
    if (notice) await notifyBoardPaymentException(notice.kind, notice.severity, notice.exceptionId);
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
const REVERSAL_KINDS: PaymentExceptionKind[] = ["REFUND", "CANCELLED", "CHARGEBACK", "REVERSED_BEFORE_ACTIVATION"];

/**
 * Audit-log note of a reversal. Code from the previous release locks and searches
 * only this note, so it is still read and written beside OrderReversal.
 */
const REVERSAL_LEDGER_TABLE = "ShopifyOrderReversal";

const ledgerRow = (db: DbClient, shopifyOrderId: string) =>
    db.auditLog.findFirst({
        where: { tableName: REVERSAL_LEDGER_TABLE, newData: { path: ["shopifyOrderId"], equals: shopifyOrderId } },
        select: { id: true },
    });

/** Two-argument advisory-lock class, apart from FACILITY_ADVISORY_CLASS and REFUND_SETTLEMENT_ADVISORY_CLASS. */
export const ORDER_REVERSAL_ADVISORY_CLASS = 3;

/**
 * Serializes a reversal being recorded on an order with a payment or clearance
 * reading it. OrderReversal's key keeps the reversal once; this lock keeps the
 * order: a reversal is either seen by an activation's check or inserted after
 * that activation commits.
 */
const lockOrderReversal = (tx: TxClient, shopifyOrderId: string) =>
    tx.$executeRaw`SELECT pg_advisory_xact_lock(${ORDER_REVERSAL_ADVISORY_CLASS}::int, hashtext(${shopifyOrderId}))`;

/**
 * Remember that an order was refunded, cancelled or disputed, once per order, so
 * no later payment or clearance activates a membership on it. The first kind
 * recorded wins, and the Board cannot resolve it away. The only writer of
 * OrderReversal.
 */
export async function recordReversal(shopifyOrderId: string, kind: PaymentExceptionKind): Promise<void> {
    await prisma.$transaction(async (tx) => {
        await lockOrderReversal(tx, shopifyOrderId);
        if (await ledgerRow(tx, shopifyOrderId)) return;
        const { count } = await tx.orderReversal.createMany({ data: [{ shopifyOrderId, kind }], skipDuplicates: true });
        if (count === 0) return;
        await tx.auditLog.create({
            data: {
                ...systemActor("webhook:shopify-refund"),
                action: "CREATE",
                tableName: REVERSAL_LEDGER_TABLE,
                affectedEntityId: 0,
                newData: { shopifyOrderId, kind },
            },
        });
    });
}

/**
 * True when the order's money went back: a recorded reversal (in OrderReversal or
 * as an audit note), or an unresolved reversal problem on it. A refunded order
 * never activates a membership; the Board decides instead. Inside a transaction it
 * takes the order's reversal lock, so a refund recorded concurrently is either seen
 * here or waits for the transaction to commit (and then finds the process by the
 * order id it wrote).
 */
export async function isOrderReversed(db: DbClient, shopifyOrderId: string): Promise<boolean> {
    if (!isRootClient(db)) await lockOrderReversal(db, shopifyOrderId);
    if (await db.orderReversal.findUnique({ where: { shopifyOrderId }, select: { shopifyOrderId: true } })) return true;
    if (await ledgerRow(db, shopifyOrderId)) return true;
    const open = await db.paymentException.findFirst({
        where: { shopifyOrderId, kind: { in: REVERSAL_KINDS }, status: { not: "RESOLVED" } },
        select: { id: true },
    });
    return !!open;
}
