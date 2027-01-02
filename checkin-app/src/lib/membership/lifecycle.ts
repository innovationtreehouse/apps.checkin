/**
 * OrgMembershipProcess lifecycle — ONE declarative definition.
 *
 * This module instances the
 * dependency-free primitives in `@/lib/lifecycle` for the membership machine:
 * the states, the transition-set predicates (as StateSets that emit BOTH a
 * client-safe `has` and a server Prisma `where` from one source), the
 * transition table, and classify/validate. It is a DEFINITION layer only — it
 * never executes a transition. Postgres stays the runtime authority; every
 * `FOR UPDATE` lock, conditional `updateMany`, and partial-unique-index +
 * P2002 catch stays at its own site and is merely *fed* the status set it names.
 *
 * Client-safe — pages import this file, and a Prisma value here would pull the
 * generated client into a page bundle. `no-restricted-imports` in
 * `eslint.config.mjs` allows `@/generated/prisma` only as `import type`.
 * Predicates therefore take booleans, not `Date | null`; the `where` fragments
 * are plain object literals typed via the generic; enum parity is compile-time
 * here and value-based only in the test.
 */
import type { Prisma, OrgMembershipProcessStatus, OrgMembershipProcessKind } from "@/generated/prisma/client";
import {
    type StateSet,
    defineStateSet,
    fromStatusWhere,
    assertNever,
    defineValidator,
    type Invariant,
    isLegalTransition as baseIsLegalTransition,
    type Transition,
    type Expect,
    type Equal,
} from "@/lib/lifecycle";

// ── Status / kind universe (local literal unions, checked against Prisma) ──────

export type ProcessStatus =
    | "INTAKE"
    | "PENDING_EXTERNAL_ACTION"
    | "PENDING_BG_REVIEW"
    | "PENDING_PAYMENT"
    | "PENDING_BG_CLEARANCE"
    | "ACTIVE"
    | "BLOCKED"
    | "PENDING_RENEWAL"
    | "RENEWAL_PENDING_BG"
    | "ARCHIVED"
    | "PENDING_REFUND";

export type ProcessKind = "INITIAL" | "RENEWAL" | "PERSON_BG" | "PERSON_AGREEMENT" | "KEY_VOLUNTEER_AGREEMENT" | "MEMBERSHIP_RESIGN";

/**
 * Narrows a household process (INITIAL/RENEWAL) to one whose orgMembershipId is set.
 * The per-person kinds (PERSON_BG, PERSON_AGREEMENT, KEY_VOLUNTEER_AGREEMENT) carry
 * none, so reaching a household-only step with one throws here.
 */
export function asHouseholdProcess<P extends { id: number; kind: ProcessKind; orgMembershipId: number | null }>(
    process: P,
): P & { orgMembershipId: number } {
    const { orgMembershipId } = process;
    if (orgMembershipId === null) {
        throw new Error(`Membership process #${process.id} (${process.kind}) has no household membership.`);
    }
    return { ...process, orgMembershipId };
}

/**
 * The membership year a household application is for. The database requires it on
 * every joining application and renewal, so reaching a household-only step without
 * one throws here.
 */
export function householdYear(process: { id: number; kind: string; membershipYear: number | null }): number {
    if (process.membershipYear === null) {
        throw new Error(`Membership process #${process.id} (${process.kind}) has no membership year.`);
    }
    return process.membershipYear;
}

/** Every declared status (for reachability's `unreachable` computation). */
export const ALL_STATUSES: readonly ProcessStatus[] = [
    "INTAKE",
    "PENDING_EXTERNAL_ACTION",
    "PENDING_BG_REVIEW",
    "PENDING_PAYMENT",
    "PENDING_BG_CLEARANCE",
    "ACTIVE",
    "BLOCKED",
    "PENDING_RENEWAL",
    "RENEWAL_PENDING_BG",
    "ARCHIVED",
    "PENDING_REFUND",
];

// Compile-time parity: these fail to compile if the schema enum drifts from the
// local union. `import type` keeps the enum out of the client bundle; the
// TEST does the value-based `assertEnumParity` counterpart.
// Type-only assertions — intentionally unreferenced; their value IS the compile check.
/* eslint-disable @typescript-eslint/no-unused-vars */
type _StatusParity = Expect<Equal<ProcessStatus, OrgMembershipProcessStatus>>;
type _KindParity = Expect<Equal<ProcessKind, OrgMembershipProcessKind>>;
/* eslint-enable @typescript-eslint/no-unused-vars */

/** Presence of the four parallel-track nullable timestamps, as booleans (client-safe). */
export type ProcessFlags = {
    contractSignedAt: boolean;
    bgConsentAt: boolean;
    bgClearedAt: boolean;
    paidAt: boolean;
};

type Where = Prisma.OrgMembershipProcessWhereInput;

// ── Legacy tag ──────────────────────────────────────────────────────────────────────────────────
// RENEWAL_PENDING_BG is dead-but-guarded: nothing writes it, but
// surviving rows are still read/guarded and it stays in the renewal
// in-flight index. Kept explicit here instead of quietly appearing in six lists.
export const LEGACY_STATUSES: readonly ProcessStatus[] = ["RENEWAL_PENDING_BG"];

/** Statuses only the generated `derivedStatus` holds: no row stores one. */
export const DERIVED_ONLY_STATUSES: readonly ProcessStatus[] = ["PENDING_REFUND"];

/** A step a row can store: every status but the derived-only PENDING_REFUND. */
export type StoredStatus = Exclude<ProcessStatus, "PENDING_REFUND">;

/** Whether `status` is a step a row can store. */
export function isStoredStatus(status: ProcessStatus): status is StoredStatus {
    return status !== "PENDING_REFUND";
}

// ── In-flight sets: ONE source per kind ───────────────────────────────
// Feeds the conditional `updateMany`/`findFirst` guards AND the index-parity test
// (each partial unique index's `WHERE status IN (…)` must equal these). Callers
// spread `[...IN_FLIGHT_*]` where Prisma's `in` wants a mutable array.

/** INITIAL still-open statuses. Matches `membership_one_inflight_initial`. */
export const IN_FLIGHT_INITIAL: readonly ProcessStatus[] = [
    "INTAKE",
    "PENDING_EXTERNAL_ACTION",
    "PENDING_BG_REVIEW",
    "PENDING_PAYMENT",
    "PENDING_BG_CLEARANCE",
];

/**
 * RENEWAL still-open statuses — includes the request-flow states and the legacy
 * RENEWAL_PENDING_BG. Matches `membership_one_inflight_renewal`.
 * BLOCKED is deliberately out (a blocked renewal is the
 * board's to resolve).
 */
export const IN_FLIGHT_RENEWAL: readonly ProcessStatus[] = [
    "PENDING_RENEWAL",
    "PENDING_EXTERNAL_ACTION",
    "PENDING_BG_REVIEW",
    "PENDING_PAYMENT",
    "PENDING_BG_CLEARANCE",
    "RENEWAL_PENDING_BG",
];

/** An in-flight RENEWAL the household has already confirmed: past PENDING_RENEWAL, or paid and owed a refund. */
export const RENEWAL_UNDERWAY: readonly ProcessStatus[] = [...IN_FLIGHT_RENEWAL.filter((s) => s !== "PENDING_RENEWAL"), "PENDING_REFUND"];

/**
 * A PERSON_BG obligation still outstanding for its subject: awaiting review, or
 * BLOCKED (a manual follow-up the board owns, never auto-reopened). NOT a
 * transition from-state — the PERSON_BG entry edge is ∅→PENDING_BG_REVIEW — so it
 * stays an existence set rather than going through `fromWhere`.
 *
 * ONE definition because two sites must agree on it: `openPersonBg`'s
 * create-idempotency guard, and the person merge's duplicate resolution. If they
 * disagreed, a status the merge didn't count as open would let a survivor end up
 * owing two concurrent 2-of-N reviews.
 */
export const personBgOpen = defineStateSet<Where>()({
    statuses: ["PENDING_BG_REVIEW", "BLOCKED"],
});

/**
 * Not yet finished or closed — every status but ACTIVE and ARCHIVED. BLOCKED counts:
 * it waits on the board, and so does PENDING_REFUND, which stays open until its
 * refund is recorded. Reopen reads it to keep one open application per household
 * (and one open person-scoped item per subject).
 */
export const openProcess = defineStateSet<Where>()({
    statuses: [
        "INTAKE",
        "PENDING_EXTERNAL_ACTION",
        "PENDING_BG_REVIEW",
        "PENDING_PAYMENT",
        "PENDING_BG_CLEARANCE",
        "BLOCKED",
        "PENDING_RENEWAL",
        "RENEWAL_PENDING_BG",
        "PENDING_REFUND",
    ],
});

// ── awaiting BG review ────────────────────────────────────────────────

type AwaitingBgRow = { kind: ProcessKind; status: ProcessStatus; bgConsentAt: boolean; bgClearedAt: boolean };

/**
 * A check review the reviewer queue lists: a PERSON_BG at PENDING_BG_REVIEW with
 * the check started and not yet cleared. A household application is never reviewed
 * itself; it waits on its people's check reviews (settleHouseholdBg).
 *
 * Hand-authored because `kind` is not a status or flag: `has` and `where` are kept
 * equal by the matrix test in lifecycle.test.ts.
 */
export const awaitingBgReview: StateSet<AwaitingBgRow, Where> = {
    statuses: ["PENDING_BG_REVIEW"],
    has: (row) => row.kind === "PERSON_BG" && row.status === "PENDING_BG_REVIEW" && row.bgConsentAt && !row.bgClearedAt,
    where: { kind: "PERSON_BG", status: { in: ["PENDING_BG_REVIEW"] }, bgConsentAt: { not: null }, bgClearedAt: null },
};

// ── membership fee settled, background check outstanding ────────────────

/**
 * The membership fee is paid in full, waiting on the board's background-check clearance. PROGRAM
 * ACCESS reads this set: a household here gets the member rate and sees
 * members-only programs even though its membership is not ACTIVE yet —
 * see lib/orgMembership.ts's MEMBERSHIP_FEE_SETTLED_PERSON_WHERE. It is NOT an answer to
 * "is this a member"; ACTIVE stays that answer for every other benefit and every
 * member-only audience.
 *
 * `paidAt` is redundant with the status today (activate() is the only writer and
 * always stamps it) and is asserted anyway — the money question must not rest on
 * a status invariant holding for a row some future path writes differently.
 */
export const membershipFeeSettledAwaitingBg = defineStateSet<Where>()({
    statuses: ["PENDING_BG_CLEARANCE"],
    flags: { paidAt: true },
});

/**
 * The steps the match audit sweeps for a payment basis: paid, and either activated,
 * waiting on the check, or owed a refund.
 */
export const PAYMENT_BASIS_AUDITED_STATUSES: readonly ProcessStatus[] = ["ACTIVE", "PENDING_BG_CLEARANCE", "PENDING_REFUND"];

// ── grantability & settled-this-cycle ────────────────

/**
 * An application a board grant can pay now: joining or renewing, at PENDING_PAYMENT.
 * NOT gated on bgClearedAt: a grant pays and the background check stays an independent
 * gate, so activate() settles an uncleared application to PENDING_BG_CLEARANCE.
 */
export const grantableApplicationWhere: Where = {
    kind: { in: ["INITIAL", "RENEWAL"] },
    status: "PENDING_PAYMENT",
};

/**
 * An application whose recorded store order counts as claimed. An ARCHIVED one was
 * abandoned, so its money is nobody's. A BLOCKED one took the money and granted no access,
 * so a refund is owed.
 */
export const claimsItsOrderWhere: Where = { status: { notIn: ["ARCHIVED", "BLOCKED"] } };

/** A filter on the recorded year. `appliesToYear: null` would match every row with no year. */
const recordedYear = (year: number | null) => year ?? { in: [] as number[] };

/** A process whose membership fee is paid, for any year it recorded: {@link settledThisCycleWhere} with no year filter. */
export const feeSettledWhere: Where = { OR: [{ status: "ACTIVE" }, membershipFeeSettledAwaitingBg.where] };

/**
 * "Settled for the live membership year" — the MONEY question: a process whose
 * membership fee is paid: terminal ACTIVE, or paid and only waiting on background
 * clearance ({@link membershipFeeSettledAwaitingBg}) — that records the live year,
 * INITIAL and RENEWAL alike. ARCHIVED (a closed
 * application) is deliberately absent: only unpaid applications can be closed, so
 * it must not extend a horizon. Read by the valid-through date, the member-pricing
 * horizon and the outreach audiences. No live year matches nothing.
 */
export const settledThisCycleWhere = (liveYear: number | null): Where => ({
    ...feeSettledWhere,
    appliesToYear: recordedYear(liveYear),
});

/**
 * "Nothing more to open this cycle" — the SWEEP question: ACTIVE for the live year,
 * OR ARCHIVED at or after `windowStart`, the instant the renewal window opened at the
 * org's midnight — the board already closed this cycle's application, and
 * opening another would pester a family it just closed out. An archive buys nothing
 * and has no year, so that arm keeps its date. Only runRenewalSweep's skip-test
 * reads this wider set; money horizons never do.
 */
export const handledThisCycleWhere = (liveYear: number | null, windowStart: Date): Where => ({
    OR: [
        { status: "ACTIVE", appliesToYear: recordedYear(liveYear) },
        { status: "ARCHIVED", stageEnteredAt: { gte: windowStart } },
    ],
});

// ── fromWhere — the CAS from-state clause ──────────────────────────────────────

/**
 * Emit the `status` clause a CAS transition guard names for its from-state. For this
 * machine the from-state name IS the status, so the emit is direct — the value is what
 * closes the drift gap: a status rename/split changes the enum (compile-caught
 * by the union-parity line) and this one emitter, and every guard that spreads
 * `...fromWhere(<status>)` moves with it, instead of ~6 hand-written `status:` literals
 * desyncing silently from the TRANSITIONS table.
 *
 * Status only: the guard keeps its transition-specific clauses (`contractSignedAt`,
 * the check-started narrowing, `isPaymentPlanRequested`) literal — not statuses, don't drift,
 * and several guards check a strict subset of the from-state. The scalar shape matches
 * the guards' hand-written `status: "X"`, so the query is the same either way.
 */
export function fromWhere(from: ProcessStatus): Where {
    return fromStatusWhere<Where>([from]);
}

// ── classify / validate ──────────────────────────────────────────────────────

/**
 * Row shape classify/validate read — all four flags as booleans, no Prisma. `kind`
 * is part of the row because the machine's own edges are kind-specific: a
 * PERSON_AGREEMENT reaches ACTIVE on the signature alone, so "what is legal here"
 * has no kind-free answer.
 */
export type ClassifyRow = { status: ProcessStatus; kind: ProcessKind } & ProcessFlags;

/** The kinds that reach ACTIVE on a signature, owing no clearance stamp. An
 *  exemption list, not an allowlist: a kind added later owes the stamp by default. */
export const SETTLES_ON_SIGNATURE: readonly ProcessKind[] = ["PERSON_AGREEMENT", "KEY_VOLUNTEER_AGREEMENT", "MEMBERSHIP_RESIGN"];

/**
 * Name a row's lifecycle state, or null when it's off-diagram. Total over the
 * status enum (exhaustive switch → assertNever): adding a status fails to compile
 * until it's handled. The named state is the status itself; the off-diagram cases
 * are impossible flag combinations a stranded/legacy row could carry.
 */
export function classify(row: ClassifyRow): ProcessStatus | null {
    switch (row.status) {
        case "INTAKE":
            // Payment cannot precede the external step — a paid INTAKE row is off-diagram.
            return row.paidAt ? null : "INTAKE";
        case "ACTIVE":
            // Convergence stamps bgClearedAt before flipping ACTIVE (payment.ts / review.ts).
            // A per-person agreement has no convergence to stamp — see SETTLES_ON_SIGNATURE.
            return row.bgClearedAt || SETTLES_ON_SIGNATURE.includes(row.kind) ? "ACTIVE" : null;
        case "PENDING_EXTERNAL_ACTION":
            return "PENDING_EXTERNAL_ACTION";
        case "PENDING_BG_REVIEW":
            return "PENDING_BG_REVIEW";
        case "PENDING_PAYMENT":
            return "PENDING_PAYMENT";
        case "PENDING_BG_CLEARANCE":
            return "PENDING_BG_CLEARANCE";
        case "BLOCKED":
            return "BLOCKED";
        case "PENDING_RENEWAL":
            return "PENDING_RENEWAL";
        case "RENEWAL_PENDING_BG":
            return "RENEWAL_PENDING_BG";
        case "ARCHIVED":
            return "ARCHIVED";
        case "PENDING_REFUND":
            // Derived only; a stored one is off-diagram.
            return null;
        default:
            return assertNever(row.status);
    }
}

/** Named invariants illegal tuples violate — the reconciler's future detection oracle. */
export const INVARIANTS: readonly Invariant<ClassifyRow>[] = [
    // Payment is stamped no earlier than PENDING_PAYMENT; INTAKE is pre-external.
    { name: "intake-is-unpaid", holds: (r) => r.status !== "INTAKE" || !r.paidAt },
    // ACTIVE is only reached through the two-track convergence, which stamps bgClearedAt —
    // for the kinds that HAVE one. markContractSigned settles a per-person agreement outright
    // (the kind-tagged PENDING_EXTERNAL_ACTION→ACTIVE edge below), owing no clearance.
    { name: "active-is-bg-cleared", holds: (r) => r.status !== "ACTIVE" || SETTLES_ON_SIGNATURE.includes(r.kind) || r.bgClearedAt },
    { name: "pending-refund-is-never-stored", holds: (r) => r.status !== "PENDING_REFUND" },
];

export const validate = defineValidator(INVARIANTS);

// ── transition table — documentation + test oracle, never executed ────────────────────────────────

/** The origin pseudo-state for entry transitions (∅). */
export type OriginState = "∅";
type TState = ProcessStatus | OriginState;

/**
 * The steps "Close application" (archiveApplication) takes and "Reopen" returns to;
 * `CLOSABLE_STATUSES` adds the legacy one. Close also requires `paidAt` null.
 * BLOCKED, PENDING_BG_CLEARANCE and ACTIVE are not closable here — closing would
 * erase a rejection or hide money. Only a household denial or archive closes a
 * BLOCKED one (`HOUSEHOLD_CLOSABLE_STATUSES`).
 */
export const ARCHIVABLE_STATUSES = [
    "INTAKE",
    "PENDING_EXTERNAL_ACTION",
    "PENDING_BG_REVIEW",
    "PENDING_PAYMENT",
    "PENDING_RENEWAL",
] as const satisfies readonly ProcessStatus[];

/**
 * Every step "Close application" takes, unpaid: the reopenable steps plus the legacy
 * RENEWAL_PENDING_BG. That one gets a close edge but no reopen edge in TRANSITIONS,
 * so it stays unreachable there.
 */
export const CLOSABLE_STATUSES = [...ARCHIVABLE_STATUSES, "RENEWAL_PENDING_BG"] as const satisfies readonly ProcessStatus[];

/** Why "Close application" refuses an application, or null when it takes it. Close is for long-idle, unpaid applications. */
export function closeRefusal(status: ProcessStatus, paid: boolean): string | null {
    if (status === "ACTIVE") return "A completed membership cannot be closed.";
    if (status === "BLOCKED") return "A blocked application cannot be closed. Reset it for re-review, or clear it with a board override.";
    if (paid) return "This application has a payment recorded. Refund it in Shopify and record the refund first, then close it.";
    if (!(CLOSABLE_STATUSES as readonly ProcessStatus[]).includes(status)) return "This application cannot be closed from its current step.";
    return null;
}

/**
 * What a household archive closes, unpaid only: a BLOCKED application closes too (its
 * rejection stays in the audit row). A denial closes these and an unpaid clearance wait.
 */
export const HOUSEHOLD_CLOSABLE_STATUSES = [...CLOSABLE_STATUSES, "BLOCKED"] as const satisfies readonly ProcessStatus[];

/** The reason on the audit row of each application a household denial closes, or a refund closes on a denied household. */
export const DENY_CLOSE_REASON = "household denied";

/**
 * "Record refund": the step each paid, open application lands in once its refund is
 * recorded. The background check is untouched. Every step keeps its place, unpaid,
 * except PENDING_BG_CLEARANCE, which only means "paid, check outstanding", so it
 * returns to PENDING_PAYMENT. BLOCKED stays BLOCKED: a refund never erases a rejection.
 * Keyed by stored step only: a refund-owed row lands by the step it is held at.
 * ACTIVE and ARCHIVED are absent: a membership's fee is not refunded here, and a
 * closed application is never paid.
 */
export const REFUND_LANDS_IN: Readonly<Partial<Record<StoredStatus, StoredStatus>>> = {
    INTAKE: "INTAKE",
    PENDING_EXTERNAL_ACTION: "PENDING_EXTERNAL_ACTION",
    PENDING_BG_REVIEW: "PENDING_BG_REVIEW",
    PENDING_PAYMENT: "PENDING_PAYMENT",
    PENDING_BG_CLEARANCE: "PENDING_PAYMENT",
    BLOCKED: "BLOCKED",
    PENDING_RENEWAL: "PENDING_RENEWAL",
    RENEWAL_PENDING_BG: "RENEWAL_PENDING_BG",
} satisfies Record<Exclude<StoredStatus, "ACTIVE" | "ARCHIVED">, StoredStatus>;

/** Where a recorded refund leaves an application stored at `held`, or null when no refund applies. */
export function refundLandsIn(held: StoredStatus): StoredStatus | null {
    return REFUND_LANDS_IN[held] ?? null;
}

/** The stored steps `REFUND_LANDS_IN` names: the steps a refund applies at. */
const REFUNDABLE_STORED: readonly StoredStatus[] = ALL_STATUSES.filter(isStoredStatus).filter((s) => refundLandsIn(s) !== null);

/**
 * A paid application the board can "Record refund" on: paid, at a step `REFUND_LANDS_IN`
 * names, or owed a refund.
 */
export const refundableApplication = defineStateSet<Where>()({
    statuses: [...REFUNDABLE_STORED, "PENDING_REFUND"],
    flags: { paidAt: true },
});

/**
 * Steps a row closed before the unpaid-only rule may still hold in
 * `archivedFromStatus`. Reopening restores them (a BLOCKED row comes back blocked);
 * of these, only a household denial or archive still closes a BLOCKED row.
 */
export const LEGACY_REOPEN_STATUSES = ["PENDING_BG_CLEARANCE", "BLOCKED"] as const satisfies readonly ProcessStatus[];

/**
 * The steps a household application leaves for BLOCKED when someone in the household
 * has a rejected check review, and returns to when that review is no longer BLOCKED.
 * The review and payment steps resume by `blockedResetStatus` instead.
 */
export const SETTLE_BLOCKABLE_STATUSES = [
    "INTAKE",
    "PENDING_RENEWAL",
    "PENDING_EXTERNAL_ACTION",
    "PENDING_BG_REVIEW",
    "PENDING_PAYMENT",
    "PENDING_BG_CLEARANCE",
] as const satisfies readonly ProcessStatus[];

/**
 * The steps past the agreement that an unpaid application leaves for
 * PENDING_EXTERNAL_ACTION when the Board cancels the signature it recorded. Any other
 * step keeps its place, unsigned: a BLOCKED one resumes at the agreement step.
 */
export const SIGNATURE_CANCEL_RETURNS = ["PENDING_PAYMENT", "PENDING_BG_CLEARANCE"] as const satisfies readonly ProcessStatus[];

/**
 * The machine edges, each carrying the enforcement site
 * it feeds. Not a runtime executor — powers isLegalTransition + reachability in
 * tests/doc-artifacts. Flag-only stamps (contractSignedAt/bgConsentAt) are not
 * status edges and are omitted; they gate the advance, not a state change.
 */
export const TRANSITIONS: readonly Transition<TState, string, ProcessKind>[] = [
    // Entry
    { from: "∅", to: "INTAKE", event: "startIntake", actor: "applicant", guardSite: "intake.ts startIntake: OrgMembership FOR UPDATE (refuses DENIED/ACTIVE/BLOCKED/open renewal) + membership_one_inflight_initial + P2002", kind: "INITIAL" },
    { from: "∅", to: "PENDING_RENEWAL", event: "createRenewalProcess", actor: "board", guardSite: "renewal.ts createRenewalProcess: OrgMembership FOR UPDATE + membership_one_inflight_renewal + P2002", kind: "RENEWAL" },
    { from: "∅", to: "PENDING_BG_REVIEW", event: "personBgTriggers", actor: "system", guardSite: "personBgTriggers.ts openPersonBg: Person FOR UPDATE", kind: "PERSON_BG" },
    { from: "∅", to: "PENDING_BG_REVIEW", event: "markCheckStarted", actor: "person/lead/reviewer/sysadmin", guardSite: "checkStarted.ts markCheckStarted: Person FOR UPDATE", kind: "PERSON_BG" },
    { from: "∅", to: "PENDING_EXTERNAL_ACTION", event: "personAgreementTriggers", actor: "system/board", guardSite: "personAgreementTriggers.ts openPersonAgreement: Person FOR UPDATE + handled-this-cycle guard", kind: "PERSON_AGREEMENT" },
    { from: "∅", to: "PENDING_EXTERNAL_ACTION", event: "adoptAgreementVersion / changeAgreementMinimum", actor: "board", guardSite: "agreementAdoption.ts openHouseholdResigns: OrgMembership FOR UPDATE (taken before any request is cancelled) + no open re-sign, in the raise transaction", kind: "MEMBERSHIP_RESIGN" },
    { from: "∅", to: "PENDING_EXTERNAL_ACTION", event: "openKvaIfNeeded", actor: "board", guardSite: "keyVolunteerProcess.ts openKvaIfNeeded (in setRoleFlag, under the BOARD role lock) / createKva (version bump)", kind: "KEY_VOLUNTEER_AGREEMENT" },
    // External step
    { from: "INTAKE", to: "PENDING_EXTERNAL_ACTION", event: "submitIntake", actor: "applicant", guardSite: "intake.ts submitIntake: updateMany CAS from INTAKE", kind: "INITIAL" },
    { from: "PENDING_RENEWAL", to: "PENDING_EXTERNAL_ACTION", event: "beginRenewal", actor: "member", guardSite: "renewal.ts beginRenewal: OrgMembership FOR UPDATE (refuses DENIED/BLOCKED) + updateMany CAS from PENDING_RENEWAL", kind: "RENEWAL" },
    // Advance
    { from: "PENDING_EXTERNAL_ACTION", to: "PENDING_PAYMENT", event: "advanceExternalIfComplete", actor: "system", guardSite: "external.ts advanceExternalIfComplete: updateMany CAS (signed + check started or cleared, unpaid)" },
    { from: "PENDING_EXTERNAL_ACTION", to: "PENDING_BG_CLEARANCE", event: "advanceExternalIfComplete", actor: "system", guardSite: "external.ts advanceExternalIfComplete: updateMany CAS (signed + check started or cleared, paid while blocked)" },
    // Signature completes a person-scoped agreement outright — no payment, no BG gate
    { from: "PENDING_EXTERNAL_ACTION", to: "ACTIVE", event: "markContractSigned", actor: "subject", guardSite: "external.ts markContractSigned: updateMany where contractSignedAt=null + fromWhere", kind: "PERSON_AGREEMENT" },
    { from: "PENDING_EXTERNAL_ACTION", to: "ARCHIVED", event: "closePersonAgreementOnLead", actor: "system", guardSite: "personAgreementTriggers.ts closePersonAgreementOnLead: in addHouseholdLead's Household lock, updateMany where contractSignedAt=null + fromWhere", kind: "PERSON_AGREEMENT" },
    { from: "PENDING_EXTERNAL_ACTION", to: "ARCHIVED", event: "closeEndedPersonAgreement", actor: "system", guardSite: "external.ts closeEndedPersonAgreement: after a Zoho check and recall, updateMany where contractSignedAt=null + zohoEnvelopeId unchanged + fromWhere", kind: "PERSON_AGREEMENT" },
    { from: "PENDING_EXTERNAL_ACTION", to: "ACTIVE", event: "markContractSigned", actor: "subject/board", guardSite: "external.ts markContractSigned: updateMany where contractSignedAt=null + fromWhere", kind: "KEY_VOLUNTEER_AGREEMENT" },
    { from: "PENDING_EXTERNAL_ACTION", to: "ACTIVE", event: "markContractSigned", actor: "lead/board", guardSite: "external.ts markContractSigned: updateMany where contractSignedAt=null + fromWhere", kind: "MEMBERSHIP_RESIGN" },
    { from: "PENDING_EXTERNAL_ACTION", to: "ARCHIVED", event: "markContractSigned closes the household's open re-sign", actor: "lead/board", guardSite: "external.ts closeOpenResigns: in the application's signature transaction, updateMany where contractSignedAt=null + fromWhere", kind: "MEMBERSHIP_RESIGN" },
    // A raised minimum archives a Key Volunteer agreement below it; every other agreement keeps its place and loses only its request.
    { from: "PENDING_EXTERNAL_ACTION", to: "ARCHIVED", event: "adoptAgreementVersion / changeAgreementMinimum", actor: "board", guardSite: "agreementAdoption.ts cancelRequests: under the advisory lock and the Person row lock, updateMany where contractSignedAt=null + request + version + fromWhere", kind: "KEY_VOLUNTEER_AGREEMENT" },
    // The Board cancels a signature it recorded by hand: an unpaid application past the agreement step returns to it.
    ...SIGNATURE_CANCEL_RETURNS.map(
        (from): Transition<TState, string, ProcessKind> => ({
            from,
            to: "PENDING_EXTERNAL_ACTION",
            event: "cancelBoardSignature",
            actor: "board",
            guardSite: "cancelSignature.ts: OrgMembership (not DENIED) + process FOR UPDATE, updateMany CAS (status read, paidAt null, BOARD_RECORDED) + COI",
        }),
    ),
    // Payment convergence
    { from: "PENDING_PAYMENT", to: "ACTIVE", event: "activate", actor: "shopify/board", guardSite: "payment.ts settle: process + OrgMembership FOR UPDATE, DENIED changes nothing (bgClearedAt set)" },
    { from: "PENDING_PAYMENT", to: "PENDING_BG_CLEARANCE", event: "activate", actor: "shopify/board", guardSite: "payment.ts settle: process + OrgMembership FOR UPDATE, DENIED changes nothing (not cleared)" },
    { from: "PENDING_PAYMENT", to: "PENDING_EXTERNAL_ACTION", event: "activate", actor: "shopify/board", guardSite: "payment.ts settle: process + OrgMembership FOR UPDATE, DENIED changes nothing (agreement unsigned)" },
    { from: "PENDING_PAYMENT", to: "ACTIVE", event: "grantMembership", actor: "board", guardSite: "grant.ts grantMembership → certifyPaymentPlan (COI) → activate" },
    // Check review (PERSON_BG): two approvals clear it, a rejection blocks it, a Board
    // reset or the rejector's change to approve sends a blocked one back. A second decision
    // on a blocked review leaves its status: the decisions say whether it is split or decided.
    { from: "PENDING_BG_REVIEW", to: "ACTIVE", event: "clearBackgroundCheck", actor: "reviewer", guardSite: "review.ts attest → clearBackgroundCheck: process FOR UPDATE (2nd APPROVE)", kind: "PERSON_BG" },
    { from: "PENDING_BG_REVIEW", to: "BLOCKED", event: "attest REJECT", actor: "reviewer", guardSite: "review.ts attest REJECT: process FOR UPDATE", kind: "PERSON_BG" },
    { from: "BLOCKED", to: "PENDING_BG_REVIEW", event: "boardResetReview", actor: "board", guardSite: "review.ts boardResetReview: process FOR UPDATE + COI", kind: "PERSON_BG" },
    { from: "BLOCKED", to: "PENDING_BG_REVIEW", event: "attest change to APPROVE", actor: "reviewer", guardSite: "review.ts attest → switchRejectionToApprove: process FOR UPDATE + COI", kind: "PERSON_BG" },
    // Naming a person whose own review is empty closes that review.
    { from: "PENDING_BG_REVIEW", to: "ARCHIVED", event: "attest names a person with an empty review", actor: "reviewer", guardSite: "review.ts nameSubject: process FOR UPDATE + holds no rejection", kind: "PERSON_BG" },
    { from: "PENDING_BG_REVIEW", to: "ARCHIVED", event: "dismissCheckStarted", actor: "reviewer/board", guardSite: "review.ts dismissCheckStarted: process FOR UPDATE + no attestation + no held rejection + COI", kind: "PERSON_BG" },
    { from: "PENDING_BG_REVIEW", to: "ARCHIVED", event: "settleHouseholdBg closes an unneeded unnamed review", actor: "system", guardSite: "settleHouseholdBg.ts closeUnneededRequestedReviews: process FOR UPDATE + no held rejection", kind: "PERSON_BG" },
    // Household application: its people's check standing moves it (settleHouseholdBg).
    { from: "PENDING_BG_REVIEW", to: "PENDING_PAYMENT", event: "settleHouseholdBg", actor: "system", guardSite: "settleHouseholdBg.ts: process FOR UPDATE + denied lock (unpaid legacy row)", legacy: true },
    { from: "PENDING_BG_REVIEW", to: "ACTIVE", event: "settleHouseholdBg", actor: "system", guardSite: "settleHouseholdBg.ts: process FOR UPDATE + denied lock (paid legacy row)", legacy: true },
    { from: "PENDING_BG_REVIEW", to: "PENDING_BG_CLEARANCE", event: "settleHouseholdBg", actor: "system", guardSite: "settleHouseholdBg.ts: process FOR UPDATE (paid on a refunded order)", legacy: true },
    { from: "PENDING_BG_CLEARANCE", to: "ACTIVE", event: "settleHouseholdBg", actor: "system", guardSite: "settleHouseholdBg.ts: process FOR UPDATE + denied lock" },
    { from: "PENDING_BG_CLEARANCE", to: "PENDING_EXTERNAL_ACTION", event: "settleHouseholdBg", actor: "system", guardSite: "settleHouseholdBg.ts: process FOR UPDATE + denied lock (agreement unsigned)" },
    { from: "PENDING_BG_REVIEW", to: "PENDING_EXTERNAL_ACTION", event: "settleHouseholdBg", actor: "system", guardSite: "settleHouseholdBg.ts: process FOR UPDATE + denied lock (legacy row, agreement unsigned)", legacy: true },
    ...SETTLE_BLOCKABLE_STATUSES.flatMap((from): Transition<TState, string, ProcessKind>[] => [
        { from, to: "BLOCKED", event: "settleHouseholdBg", actor: "system", guardSite: "settleHouseholdBg.ts: process FOR UPDATE, a person in the household has a BLOCKED check review" },
        { from: "BLOCKED", to: from, event: "settleHouseholdBg", actor: "system", guardSite: "settleHouseholdBg.ts resumeStatus: process FOR UPDATE, every recorded blocking review no longer BLOCKED" },
    ]),
    // A household row blocked by a household attestation before cutover: Board reset only.
    { from: "BLOCKED", to: "PENDING_PAYMENT", event: "boardResetReview", actor: "board", guardSite: "review.ts boardResetReview: process FOR UPDATE + COI (legacy household row, unpaid)", legacy: true },
    { from: "BLOCKED", to: "PENDING_BG_CLEARANCE", event: "boardResetReview", actor: "board", guardSite: "review.ts boardResetReview: process FOR UPDATE + COI (legacy household row, paid and signed)", legacy: true },
    { from: "BLOCKED", to: "PENDING_EXTERNAL_ACTION", event: "boardResetReview", actor: "board", guardSite: "review.ts boardResetReview: process FOR UPDATE + COI (legacy household row, unsigned, or unpaid with its check not started)", legacy: true },
    // Refund recorded by the board, or by a denied household's store refund: money undone, background check untouched. Every
    // other step only loses paidAt (flag-only, no status edge). On a DENIED household the application closes instead.
    ...ALL_STATUSES.filter(isStoredStatus).flatMap((from): Transition<TState, string, ProcessKind>[] => {
        const to = refundLandsIn(from);
        return to && to !== from
            ? [{ from, to, event: "recordRefund", actor: "board/sysadmin", guardSite: "refund.ts OrgMembership FOR UPDATE (not DENIED) + updateMany CAS (paidAt set) + COI for a person" }]
            : [];
    }),
    ...REFUNDABLE_STORED.map(
        (from): Transition<TState, string, ProcessKind> => ({
            from,
            to: "ARCHIVED",
            event: "recordRefund",
            actor: "board/sysadmin, or a store refund on a DENIED household",
            guardSite: "refund.ts OrgMembership FOR UPDATE (DENIED) + updateMany CAS (paidAt set) + COI for a person",
            ...(from === "RENEWAL_PENDING_BG" ? { legacy: true } : {}),
        }),
    ),
    // A refund-owed row is always a DENIED household's, so its refund closes it.
    { from: "PENDING_REFUND", to: "ARCHIVED", event: "recordRefund", actor: "board/sysadmin, or a store refund on a DENIED household", guardSite: "refund.ts OrgMembership FOR UPDATE (DENIED) + updateMany CAS (paidAt set) + COI for a person" },
    // Close application — unpaid steps only
    { from: "RENEWAL_PENDING_BG", to: "ARCHIVED", event: "archiveApplication", actor: "board", guardSite: "archive.ts updateMany CAS (status read, paidAt null) + COI", legacy: true },
    ...ARCHIVABLE_STATUSES.map(
        (from): Transition<TState, string, ProcessKind> => ({
            from,
            to: "ARCHIVED",
            event: "archiveApplication",
            actor: "board",
            guardSite: "archive.ts updateMany CAS (status read, paidAt null) + COI",
        }),
    ),
    // A household denial or archive closes its unpaid applications, BLOCKED included.
    ...HOUSEHOLD_CLOSABLE_STATUSES.map(
        (from): Transition<TState, string, ProcessKind> => ({
            from,
            to: "ARCHIVED",
            event: "closeHouseholdApplications",
            actor: "board/system",
            guardSite: "archive.ts closeHouseholdApplications: updateMany CAS (status read, paidAt null), in the household deny or archive transaction, or an earlier year's renewal in the next year's renewal open",
            ...(from === "RENEWAL_PENDING_BG" ? { legacy: true } : {}),
        }),
    ),
    // A denial or the next year's renewal open closes an unpaid clearance wait too; an archive refuses it.
    { from: "PENDING_BG_CLEARANCE", to: "ARCHIVED", event: "closeHouseholdApplications", actor: "board/system", guardSite: "archive.ts closeHouseholdApplications: updateMany CAS (status read, paidAt null), in the household deny transaction or the next year's renewal open" },
    // Reopen — back to the step the close captured. ARCHIVED rests but is not sealed.
    ...ARCHIVABLE_STATUSES.map(
        (to): Transition<TState, string, ProcessKind> => ({
            from: "ARCHIVED",
            to,
            event: "unarchiveApplication",
            actor: "board",
            guardSite: "archive.ts updateMany CAS + OrgMembership FOR UPDATE + COI + P2002",
        }),
    ),
    ...LEGACY_REOPEN_STATUSES.map(
        (to): Transition<TState, string, ProcessKind> => ({
            from: "ARCHIVED",
            to,
            event: "unarchiveApplication",
            actor: "board",
            guardSite: "archive.ts (row closed before the unpaid-only rule)",
            legacy: true,
        }),
    ),
];

/** True if some declared edge matches from→to (optionally within `kind`). */
export function isLegalTransition(from: ProcessStatus, to: ProcessStatus, kind?: ProcessKind): boolean {
    return baseIsLegalTransition(TRANSITIONS, from, to, kind);
}

/** Entry states for reachability analysis (the ∅-edges' targets). */
export const INITIAL_STATES: readonly ProcessStatus[] = ["INTAKE", "PENDING_RENEWAL", "PENDING_BG_REVIEW"];

/** Every declared kind — the second axis of the exhaustive state-space test. */
export const ALL_KINDS: readonly ProcessKind[] = ["INITIAL", "RENEWAL", "PERSON_BG", "PERSON_AGREEMENT", "KEY_VOLUNTEER_AGREEMENT", "MEMBERSHIP_RESIGN"];

/**
 * Every step `unarchiveApplication` restores to: what close accepts today, plus what
 * rows closed under the older, wider rule may hold — including the legacy
 * RENEWAL_PENDING_BG, which TRANSITIONS omits on purpose (lifecycle.test.ts pins it).
 */
export const RESTORABLE_STATUSES: ReadonlySet<ProcessStatus> = new Set(
    ALL_STATUSES.filter((s) => s !== "ACTIVE" && s !== "ARCHIVED" && !DERIVED_ONLY_STATUSES.includes(s)),
);

/**
 * Processes a Zoho completion webhook may land on: anything but a closed
 * (ARCHIVED) one, so an archived PERSON_AGREEMENT is never revived. BLOCKED is
 * still live — the board may reset it — so a signature arriving then still counts.
 */
export const zohoWebhookMatchable = defineStateSet<Where>()({
    statuses: ALL_STATUSES.filter((s) => s !== "ARCHIVED"),
});
