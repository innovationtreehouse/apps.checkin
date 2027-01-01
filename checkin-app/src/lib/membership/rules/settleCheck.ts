import type { RecordedBlock } from "@/lib/membership/checkGate";
import type { ProcessStatus } from "@/lib/membership/lifecycle";

/** Waiting steps where only a stamp is owed; the step's own event moves the status on. */
const STAMPS: readonly ProcessStatus[] = ["PENDING_EXTERNAL_ACTION", "PENDING_PAYMENT"];
/** Held steps that nothing but a clearance moves: they converge on payment. */
export const CONVERGES: readonly ProcessStatus[] = ["PENDING_BG_REVIEW", "PENDING_BG_CLEARANCE"];

type PaidFacts = { paidAt: Date | null; shopifyOrderId: string | null };

/**
 * `block`: what a BLOCKED application's audit rows say blocked it, null when that was
 * not a check review. `recordedStillBlocked`: how many of its recorded reviews are still
 * BLOCKED, whichever household their people are in now. `orderRead`: the store was
 * already asked about the order.
 */
export type BlockFacts = { block: RecordedBlock | null; recordedStillBlocked: number; orderRead: boolean };

export type BlockStep =
    | { do: "carryOn" }
    | { do: "stop" }
    /** A lifted block on a paid application may activate it, so the store is asked about its order first. */
    | { do: "readOrder" }
    | { do: "resume"; block: RecordedBlock };

/** What a block already on the application does to it first. Only an application at BLOCKED has one. */
export function blockStep(app: { status: ProcessStatus } & PaidFacts, { block, recordedStillBlocked, orderRead }: BlockFacts): BlockStep {
    if (app.status !== "BLOCKED") return { do: "carryOn" };
    if (block === null || recordedStillBlocked) return { do: "stop" };
    if (!orderRead && app.paidAt && app.shopifyOrderId) return { do: "readOrder" };
    return { do: "resume", block };
}

/**
 * Whether the household clears. `qualifies` is `householdQualifies` over the same
 * members. "closeUnnamedReviews": only a review naming nobody holds it, and a lead
 * with a valid check date has made that review unneeded, so it clears once those
 * reviews are closed.
 */
export function clearanceNeed(members: readonly { isHouseholdLead: boolean; dateValid: boolean }[], qualifies: boolean): "clears" | "closeUnnamedReviews" | "stop" {
    if (qualifies) return "clears";
    return members.some((m) => m.isHouseholdLead && m.dateValid) ? "closeUnnamedReviews" : "stop";
}

export type ClearedStep =
    | { do: "stamp"; advanceExternal: boolean }
    | { do: "nothing" }
    /** An unsigned row never reaches payment or activation: it waits, cleared, at the agreement step, whose advance moves it on. */
    | { do: "awaitSignature"; reason: string }
    /** PENDING_BG_CLEARANCE holds, cleared, an application whose order is reversed. */
    | { do: "converge"; to: "PENDING_BG_CLEARANCE" | "ACTIVE" | "PENDING_PAYMENT" };

type ReadReversal = { do: "readReversal"; shopifyOrderId: string };
type ClearingFacts = PaidFacts & { contractSignedAt: Date | null };

/**
 * Where a clearance takes an application at `status`. "readReversal": call again with
 * whether that order is reversed. That read locks the order's reversal, so it is asked
 * for only when the answer decides.
 */
export function clearedStep(status: ProcessStatus, app: ClearingFacts): ClearedStep | ReadReversal;
export function clearedStep(status: ProcessStatus, app: ClearingFacts, orderReversed: boolean): ClearedStep;
export function clearedStep(status: ProcessStatus, app: ClearingFacts, orderReversed?: boolean): ClearedStep | ReadReversal {
    if (STAMPS.includes(status)) return { do: "stamp", advanceExternal: status === "PENDING_EXTERNAL_ACTION" };
    if (!CONVERGES.includes(status)) return { do: "nothing" };
    if (!app.contractSignedAt) return { do: "awaitSignature", reason: `household qualifies on its people's checks; ${app.paidAt ? "paid but " : ""}the agreement is unsigned` };
    if (!app.paidAt) return { do: "converge", to: "PENDING_PAYMENT" };
    if (app.shopifyOrderId && orderReversed === undefined) return { do: "readReversal", shopifyOrderId: app.shopifyOrderId };
    return { do: "converge", to: orderReversed ? "PENDING_BG_CLEARANCE" : "ACTIVE" };
}
