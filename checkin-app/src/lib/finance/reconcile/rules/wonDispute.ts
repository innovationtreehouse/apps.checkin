import type { PaymentExceptionStatus } from "@/generated/prisma/client";
import type { ProcessStatus } from "@/lib/membership/lifecycle";
import type { PaymentExceptionKind } from "../exceptions";

/** Why a dispute can't be recorded as won: 503 when the store can't answer, else 409. */
export type WonDisputeRefusal = { status: 409 | 503; message: string };

const refuse = (status: 409 | 503, message: string): WonDisputeRefusal => ({ status, message });

/** Also the refusal when another Board member resolves the problem first. */
export const NO_OPEN_PROBLEM = refuse(409, "No open payment exception with that ID");

/** Only an open chargeback on a store order can be won. */
export function disputeRefusal(
    exception: { kind: PaymentExceptionKind; status: PaymentExceptionStatus; shopifyOrderId: string | null } | null,
): WonDisputeRefusal | null {
    if (!exception || exception.status === "RESOLVED") return NO_OPEN_PROBLEM;
    if (exception.kind !== "CHARGEBACK" || !exception.shopifyOrderId) return refuse(409, "Only a chargeback on a store order can be cleared as a won dispute.");
    return null;
}

/**
 * What the store's answers refuse. `returned` is whether its balance records show the
 * disputed money back, null when they are not connected. `live` is the order's own
 * reversal, null for none, and is left out until the order has been asked about.
 */
export function storeRefusal({ returned, live }: { returned: boolean | null; live?: PaymentExceptionKind | "UNREADABLE" | null }): WonDisputeRefusal | null {
    if (returned === null) return refuse(503, "The store's payment records are not connected, so the dispute's outcome cannot be checked.");
    if (!returned) return refuse(409, "The store's payment records do not show this dispute's money returned yet. Wait for the next sync, or check the dispute in Shopify.");
    if (live === "UNREADABLE") return refuse(503, "The store could not be asked about this order. Try again shortly.");
    if (live) return refuse(409, "The store shows this order refunded or cancelled, so the dispute's win does not release it. Record the refund instead.");
    return null;
}

/**
 * What the app's own records refuse, as read under the order's locks: `paidSince` counts
 * applications paid on the order after the first read, and `otherProblems` its open
 * refund and cancellation problems. An order with no ledger row can still be cleared.
 */
export function ledgerRefusal(
    { paidSince, ledger, otherProblems }: { paidSince: number; ledger: { kind: string | null } | null; otherProblems: number },
): WonDisputeRefusal | null {
    if (paidSince) return refuse(409, "A payment on this order was recorded while you were looking. Reload and try again.");
    if (ledger && ledger.kind !== "CHARGEBACK") return refuse(409, "This order was refunded or cancelled; only a dispute can be cleared.");
    if (otherProblems) return refuse(409, "This order has an open refund or cancellation problem. Settle that one first.");
    return null;
}

/** Whether an unmarked application's clearance stamp comes off, so its settle judges the check again. */
export function reclears(row: { status: ProcessStatus; bgClearedAt: Date | null }): boolean {
    return row.status === "PENDING_BG_CLEARANCE" && row.bgClearedAt !== null;
}
