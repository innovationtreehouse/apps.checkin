import type { CheckGate, CloseReason } from "@/generated/prisma/client";
import type { TrackColumn } from "@/lib/membership/derivation";
import type { ProcessKind, ProcessStatus } from "@/lib/membership/lifecycle";

/** `status` and the track columns that make the database derive it. Spread it into a fixture's `data`. */
export type ApplicationTrackColumns = { status: ProcessStatus; checkGate?: CheckGate; archivedReason?: CloseReason | null } & Partial<Record<TrackColumn, Date | null>>;

export type ApplicationTrackOptions = {
    /** The time the set columns record; now by default. */
    at?: Date;
    /** The household check gate, where the status allows more than one. */
    gate?: CheckGate;
    /** Why an ARCHIVED row closed; the board's close for its kind by default. */
    reason?: CloseReason | null;
    /** A BLOCKED household application held by the legacy household block, its gate left as it is. */
    legacyBlock?: boolean;
};

type OpenColumns = Omit<ApplicationTrackColumns, "status">;

const AGREEMENT_KINDS: readonly ProcessKind[] = ["PERSON_AGREEMENT", "KEY_VOLUNTEER_AGREEMENT", "MEMBERSHIP_RESIGN"];

/**
 * The columns a fixture writes for a `kind` row at `status`: `status` itself, and the
 * track columns whose values make the derivation give `status` whatever the row's
 * other columns hold, so it serves a create and an update alike. Write it through
 * `fixtureClient`. Throws for a status the derivation never gives `kind`.
 */
export function applicationTracks(kind: ProcessKind, status: ProcessStatus, opts: ApplicationTrackOptions = {}): ApplicationTrackColumns {
    const at = opts.at ?? new Date();
    if (status === "ARCHIVED") {
        noGate(opts.gate, status);
        return { status, archivedAt: at, archivedReason: opts.reason === undefined ? boardCloseReason(kind) : opts.reason };
    }
    if (opts.reason !== undefined) throw new Error(`applicationTracks: a close reason needs ARCHIVED, not ${status}`);
    if (opts.legacyBlock) {
        if (kind !== "INITIAL" && kind !== "RENEWAL") throw new Error(`applicationTracks: a ${kind} row has no legacy block`);
        if (status !== "BLOCKED") throw new Error(`applicationTracks: a legacy block needs BLOCKED, not ${status}`);
        if (opts.gate !== undefined) throw new Error("applicationTracks: a legacy block leaves the gate as it is");
        return { status, archivedAt: null, archivedReason: null, activatedAt: null, refundOwedAt: null, blockedAt: at };
    }
    const open = { archivedAt: null, archivedReason: null };
    if (kind === "PERSON_BG") return { status, ...open, ...checkReview(status, at, opts.gate) };
    if (AGREEMENT_KINDS.includes(kind)) return { status, ...open, ...agreement(kind, status, at, opts.gate) };
    return { status, ...open, ...householdApplication(kind, status, at, opts.gate) };
}

function boardCloseReason(kind: ProcessKind): CloseReason | null {
    if (kind === "PERSON_BG") return "REVIEW_CLOSED";
    return AGREEMENT_KINDS.includes(kind) ? null : "BOARD";
}

function underivable(kind: ProcessKind, status: ProcessStatus): Error {
    return new Error(`applicationTracks: no ${kind} row derives ${status}`);
}

function noGate(gate: CheckGate | undefined, status: ProcessStatus): void {
    if (gate !== undefined) throw new Error(`applicationTracks: ${status} on this kind takes no gate`);
}

/** `chosen`, or `fallback` when none was chosen; throws for a gate that would derive another status. */
function gateFor(status: ProcessStatus, chosen: CheckGate | undefined, allowed: readonly CheckGate[], fallback: CheckGate): CheckGate {
    const gate = chosen ?? fallback;
    if (!allowed.includes(gate)) throw new Error(`applicationTracks: a ${gate} gate does not derive ${status}`);
    return gate;
}

function checkReview(status: ProcessStatus, at: Date, gate: CheckGate | undefined): OpenColumns {
    noGate(gate, status);
    if (status === "BLOCKED") return { blockedAt: at };
    if (status === "ACTIVE") return { blockedAt: null, bgClearedAt: at };
    if (status === "PENDING_BG_REVIEW") return { blockedAt: null, bgClearedAt: null };
    throw underivable("PERSON_BG", status);
}

function agreement(kind: ProcessKind, status: ProcessStatus, at: Date, gate: CheckGate | undefined): OpenColumns {
    noGate(gate, status);
    if (status === "ACTIVE") return { contractSignedAt: at };
    if (status === "PENDING_EXTERNAL_ACTION") return { contractSignedAt: null };
    throw underivable(kind, status);
}

const NOT_BLOCKED: readonly CheckGate[] = ["NOT_STARTED", "UNDERWAY", "CLEARED"];

function householdApplication(kind: ProcessKind, status: ProcessStatus, at: Date, gate: CheckGate | undefined): OpenColumns {
    if (status === "ACTIVE") {
        noGate(gate, status);
        return { activatedAt: at };
    }
    if (status === "PENDING_REFUND") {
        noGate(gate, status);
        return { activatedAt: null, refundOwedAt: at };
    }
    const live = { activatedAt: null, refundOwedAt: null };
    if (status === "BLOCKED") return { ...live, checkGate: gateFor(status, gate, ["BLOCKED"], "BLOCKED") };
    const unblocked = { ...live, blockedAt: null };
    if ((status === "INTAKE" && kind === "INITIAL") || (status === "PENDING_RENEWAL" && kind === "RENEWAL")) {
        return { ...unblocked, submittedAt: null, checkGate: gateFor(status, gate, NOT_BLOCKED, "NOT_STARTED") };
    }
    const submitted = { ...unblocked, submittedAt: at };
    if (status === "PENDING_EXTERNAL_ACTION") {
        return { ...submitted, contractSignedAt: null, checkGate: gateFor(status, gate, NOT_BLOCKED, "NOT_STARTED") };
    }
    if (status === "PENDING_PAYMENT") {
        return { ...submitted, contractSignedAt: at, paidAt: null, checkGate: gateFor(status, gate, ["UNDERWAY", "CLEARED"], "UNDERWAY") };
    }
    if (status === "PENDING_BG_CLEARANCE") {
        return { ...submitted, contractSignedAt: at, paidAt: at, checkGate: gateFor(status, gate, ["NOT_STARTED", "UNDERWAY"], "UNDERWAY") };
    }
    throw underivable(kind, status);
}
