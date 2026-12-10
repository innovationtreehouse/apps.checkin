/**
 * ProgramParticipant enrollment, declared once: its named states, its invariants,
 * and the ENROLLMENT machine. The engine (`@/lib/lifecycle/machine`) runs the
 * machine's steps; the sealed client refuses a write of its columns, or a delete of
 * its rows, anywhere else.
 *
 * Client-safe — a Prisma value here would pull the generated client into a page
 * bundle. `no-restricted-imports` in `eslint.config.mjs` allows
 * `@/generated/prisma` only as `import type`, so the status union is a local
 * string-literal type checked against the Prisma enum by a TYPE-ONLY parity line.
 */
import {
    defineStateSet,
    fromStatusWhere,
    assertNever,
    defineValidator,
    type Invariant,
    type Transition,
    type Expect,
    type Equal,
} from '@/lib/lifecycle';
import { defineStepMachine, stepTransitionsOf } from '@/lib/lifecycle/machine';
import type { Prisma, ProgramParticipantStatus as PrismaStatus } from '@/generated/prisma/client';

/** Local status union — the trunk `status` column. `∅` (no row) is not a status
 *  value; it appears only in the transition table. */
export type ProgramParticipantStatus = 'PENDING' | 'ACTIVE' | 'WITHDRAWN' | 'RESERVED';

// Parity: fails to compile if the schema enum and this union diverge.
// The runtime twin (assertEnumParity) lives in the unit test.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _Parity = Expect<Equal<ProgramParticipantStatus, PrismaStatus>>;

type Where = Prisma.ProgramParticipantWhereInput;

/**
 * The row shape the client-safe predicates see: nullable timestamps collapsed to
 * PRESENCE booleans (keep `Date | null` out of the predicate). Map a DB
 * row with `toRow` below.
 */
export type EnrollmentRow = {
    status: ProgramParticipantStatus;
    inventoryHeldAt: boolean;
    isPaymentPlanRequested: boolean;
    paymentPlanDeniedAt: boolean;
};

/** Collapse a persisted row's nullable columns to the presence booleans the
 *  definition consumes. Client-safe (takes already-derived booleans is fine too). */
export function toRow(db: {
    status: ProgramParticipantStatus;
    inventoryHeldAt: Date | null;
    isPaymentPlanRequested: boolean;
    paymentPlanDeniedAt: Date | null;
}): EnrollmentRow {
    return {
        status: db.status,
        inventoryHeldAt: db.inventoryHeldAt !== null,
        isPaymentPlanRequested: db.isPaymentPlanRequested,
        paymentPlanDeniedAt: db.paymentPlanDeniedAt !== null,
    };
}

// ---- STATES table ------------------------------------------------------
// held = inventoryHeldAt (nullable TIMESTAMP → `flags`/presence);
// req  = isPaymentPlanRequested (genuine BOOLEAN column → `equals`/value);
// den  = paymentPlanDeniedAt (nullable TIMESTAMP → `flags`/presence).

const mk = defineStateSet<Where>();

export const STATES = {
    /** PENDING, held=null, req=FALSE, den=null. Plain checkout, 7-day non-payment
     *  clock. `req=false` is what makes the sweep SKIP PENDING_HOLD_FAILED. */
    PENDING_UNPAID: mk({
        statuses: ['PENDING'] as const,
        flags: { inventoryHeldAt: false, paymentPlanDeniedAt: false },
        equals: { isPaymentPlanRequested: false },
    }),
    /** PENDING, held=null, req=TRUE, den=null. Apply-time −1 failed → no seat held;
     *  the board finishes it (reconciliation queue). NEVER auto-swept (req=true). */
    PENDING_HOLD_FAILED: mk({
        statuses: ['PENDING'] as const,
        flags: { inventoryHeldAt: false, paymentPlanDeniedAt: false },
        equals: { isPaymentPlanRequested: true },
    }),
    /** PENDING, held=set, req=TRUE, den=null. Applied, seat held, awaiting board. */
    PENDING_HELD: mk({
        statuses: ['PENDING'] as const,
        flags: { inventoryHeldAt: true, paymentPlanDeniedAt: false },
        equals: { isPaymentPlanRequested: true },
    }),
    /** PENDING, held=set, req=FALSE, den=set. Denied, seat still held. */
    PENDING_HELD_DENIED: mk({
        statuses: ['PENDING'] as const,
        flags: { inventoryHeldAt: true, paymentPlanDeniedAt: true },
        equals: { isPaymentPlanRequested: false },
    }),
    /** ACTIVE, held=null. req/den are vestigial don't-cares once ACTIVE;
     *  the validator asserts only held=null (I1). */
    ACTIVE: mk({
        statuses: ['ACTIVE'] as const,
        flags: { inventoryHeldAt: false },
    }),
    /** WITHDRAWN, held=null, endedAt set. The row stays as history of a person
     *  who took part and left; re-enrollment reactivates it. */
    WITHDRAWN: mk({
        statuses: ['WITHDRAWN'] as const,
        flags: { inventoryHeldAt: false },
    }),
    /** RESERVED, held=null. A leader holds the seat until the family confirms; nothing
     *  is owed, so no checkout, hold or payment-plan guard admits it. */
    RESERVED: mk({
        statuses: ['RESERVED'] as const,
        flags: { inventoryHeldAt: false },
    }),
} as const;

// ---- fromWhere (CAS from-state) -----------------------------------

/** The named present-row states — the keys of STATES, i.e. every state a CAS
 *  guard can transition FROM. */
export type FromStateName = keyof typeof STATES;

/**
 * Emit the `status` clause a CAS transition guard names for its from-state, sourced
 * from STATES so a status rename/split flows into every guard that spreads it.
 * All enrollment PENDING_* states share `status:'PENDING'`; ACTIVE is its
 * own status — the scalar shape matches what the guards hand-write, so the
 * query is the same either way.
 *
 * It emits ONLY the status, so every PENDING_* name emits the same filter. Reads use it;
 * a write takes its whole filter from ENROLLMENT_WRITES.
 */
export function fromWhere(from: FromStateName): Where {
    return fromStatusWhere<Where>(STATES[from].statuses);
}

// ---- classify (total switch) --------------------------------------

/** The named present-row states. `classify` only sees existing rows, so it never
 *  returns the no-row `∅`. */
export type EnrollmentStateName =
    | 'PENDING_UNPAID'
    | 'PENDING_HOLD_FAILED'
    | 'PENDING_HELD'
    | 'PENDING_HELD_DENIED'
    | 'ACTIVE'
    | 'WITHDRAWN'
    | 'RESERVED';

/**
 * Name the row's legal state, or `null` if it is off-diagram (an I1–I4 violation,
 * i.e. crash-window corruption or a future bug). Total over the status union:
 * adding a status value fails to compile until handled (assertNever default).
 */
export function classify(row: EnrollmentRow): EnrollmentStateName | null {
    switch (row.status) {
        case 'ACTIVE':
            // I1: ACTIVE ⟹ held null. A held seat on an ACTIVE row is off-diagram.
            return row.inventoryHeldAt ? null : 'ACTIVE';
        case 'WITHDRAWN':
            // I2: a held seat is only ever on a PENDING row.
            return row.inventoryHeldAt ? null : 'WITHDRAWN';
        case 'RESERVED':
            return row.inventoryHeldAt ? null : 'RESERVED';
        case 'PENDING':
            if (!row.inventoryHeldAt) {
                // held=null: I4 — a denial is only ever stamped on a held seat.
                if (row.paymentPlanDeniedAt) return null;
                // `req` is the discriminator between the two held=null states.
                return row.isPaymentPlanRequested ? 'PENDING_HOLD_FAILED' : 'PENDING_UNPAID';
            }
            // held=set: I3 — exactly one of {req∧¬den} (awaiting) or {¬req∧den} (denied).
            if (row.isPaymentPlanRequested && !row.paymentPlanDeniedAt) return 'PENDING_HELD';
            if (!row.isPaymentPlanRequested && row.paymentPlanDeniedAt) return 'PENDING_HELD_DENIED';
            return null; // both or neither → off-diagram
        default:
            return assertNever(row.status);
    }
}

// ---- validate (invariants I1–I4) -----------------------------------------

const INVARIANTS: readonly Invariant<EnrollmentRow>[] = [
    // I1 — ACTIVE ⟹ held = null. The money invariant (a −1 that never comes back).
    { name: 'I1', holds: (r) => r.status !== 'ACTIVE' || !r.inventoryHeldAt },
    // I2 — held ≠ null ⟹ status = PENDING. Corollary of I1.
    { name: 'I2', holds: (r) => !r.inventoryHeldAt || r.status === 'PENDING' },
    // I3 — PENDING ∧ held ⟹ exactly one of {req∧¬den} or {¬req∧den} (never both/neither).
    {
        name: 'I3',
        holds: (r) => {
            if (r.status !== 'PENDING' || !r.inventoryHeldAt) return true;
            const awaiting = r.isPaymentPlanRequested && !r.paymentPlanDeniedAt;
            const denied = !r.isPaymentPlanRequested && r.paymentPlanDeniedAt;
            return awaiting !== denied; // exactly one (they can't both be true)
        },
    },
    // I4 — PENDING ∧ held = null ⟹ den = null. UNPAID and HOLD_FAILED both satisfy
    // this; they differ only by `req`, a discriminator not an invariant.
    {
        name: 'I4',
        holds: (r) => !(r.status === 'PENDING' && !r.inventoryHeldAt && r.paymentPlanDeniedAt),
    },
];

/** Return `{ invariant }` for the first violated invariant, or null when clean. */
export const validate = defineValidator(INVARIANTS);

// ---- ENROLLMENT (the machine) ---------------------------------------------

const PENDING_STATES = ['PENDING_UNPAID', 'PENDING_HOLD_FAILED', 'PENDING_HELD', 'PENDING_HELD_DENIED'] as const;

/**
 * The enrollment machine. Each step is one compare-and-set: the rows it may take and
 * the state columns it writes; a command adds the row's other columns beside them.
 * Each event's admitting step takes exactly the event's `from` states
 * (`checkAdmission`, and enrollmentGuards.integration.test.ts on Postgres).
 */
export const ENROLLMENT = defineStepMachine('ProgramParticipant')({
    key: ['programId', 'personId'],
    entity: 'personId',
    secondary: 'programId',
    columns: ['status', 'inventoryHeldAt', 'isPaymentPlanRequested', 'paymentPlanDeniedAt'],
    statuses: ['PENDING', 'ACTIVE', 'WITHDRAWN', 'RESERVED'],
    states: ['PENDING_UNPAID', 'PENDING_HOLD_FAILED', 'PENDING_HELD', 'PENDING_HELD_DENIED', 'ACTIVE', 'WITHDRAWN', 'RESERVED'],
    classify: (row) => classify(toRow(row)),
    creates: {
        enrollPaid: { to: 'PENDING_UNPAID', actor: 'user/admin', data: () => ({ status: 'PENDING' }) },
        enrollComp: { to: 'ACTIVE', actor: 'user/admin', data: () => ({ status: 'ACTIVE' }) },
        reserve: { to: 'RESERVED', actor: 'leader/administrator/board', data: () => ({ status: 'RESERVED' }) },
    },
    steps: {
        // A denied request is never re-flagged: the family follows up with finance instead.
        requestFlag: {
            where: { status: 'PENDING', isPaymentPlanRequested: false, paymentPlanDeniedAt: null },
            data: () => ({ isPaymentPlanRequested: true }),
        },
        takeHold: {
            where: { status: 'PENDING', inventoryHeldAt: null },
            data: (now) => ({ isPaymentPlanRequested: true, inventoryHeldAt: now, paymentPlanDeniedAt: null }),
        },
        requestWithoutHold: {
            where: { status: 'PENDING', inventoryHeldAt: null, isPaymentPlanRequested: false },
            data: () => ({ isPaymentPlanRequested: true }),
        },
        retryWithoutHold: {
            where: { status: 'PENDING', inventoryHeldAt: null, isPaymentPlanRequested: true },
            data: () => ({ isPaymentPlanRequested: true }),
        },
        manualHold: {
            where: { status: 'PENDING', inventoryHeldAt: null, isPaymentPlanRequested: true },
            data: (now) => ({ inventoryHeldAt: now }),
        },
        activateHeld: {
            where: { status: 'PENDING', inventoryHeldAt: { not: null } },
            data: () => ({ status: 'ACTIVE', inventoryHeldAt: null }),
        },
        activateUnheld: {
            where: { status: 'PENDING', inventoryHeldAt: null },
            data: () => ({ status: 'ACTIVE', inventoryHeldAt: null }),
        },
        approveHeld: {
            where: { status: 'PENDING', isPaymentPlanRequested: true, inventoryHeldAt: { not: null } },
            data: () => ({ status: 'ACTIVE', isPaymentPlanRequested: false, inventoryHeldAt: null }),
        },
        approveUnheld: {
            where: { status: 'PENDING', isPaymentPlanRequested: true, inventoryHeldAt: null },
            data: () => ({ status: 'ACTIVE', isPaymentPlanRequested: false, inventoryHeldAt: null }),
        },
        enrollByHandHeld: {
            where: { status: 'PENDING', inventoryHeldAt: { not: null } },
            data: () => ({ status: 'ACTIVE', isPaymentPlanRequested: false, inventoryHeldAt: null }),
        },
        enrollByHandUnheld: {
            where: { status: 'PENDING', inventoryHeldAt: null },
            data: () => ({ status: 'ACTIVE', isPaymentPlanRequested: false, inventoryHeldAt: null }),
        },
        denyHeld: {
            where: { status: 'PENDING', isPaymentPlanRequested: true, inventoryHeldAt: { not: null } },
            data: (now) => ({ isPaymentPlanRequested: false, paymentPlanDeniedAt: now }),
        },
        denyUnheld: {
            where: { status: 'PENDING', isPaymentPlanRequested: true, inventoryHeldAt: null },
            data: () => ({ isPaymentPlanRequested: false }),
        },
        // A reservation is removed outright, never withdrawn.
        withdraw: { where: { status: { in: ['PENDING', 'ACTIVE'] } }, data: () => ({ status: 'WITHDRAWN' }) },
        releaseWithdrawnHold: { where: { status: 'WITHDRAWN', inventoryHeldAt: { not: null } }, data: () => ({ inventoryHeldAt: null }) },
        reenrollPaid: {
            where: { status: 'WITHDRAWN' },
            data: () => ({ status: 'PENDING', isPaymentPlanRequested: false, paymentPlanDeniedAt: null, inventoryHeldAt: null }),
        },
        reenrollComp: {
            where: { status: 'WITHDRAWN' },
            data: () => ({ status: 'ACTIVE', isPaymentPlanRequested: false, paymentPlanDeniedAt: null, inventoryHeldAt: null }),
        },
        confirmPaid: {
            where: { status: 'RESERVED' },
            data: () => ({ status: 'PENDING', isPaymentPlanRequested: false, paymentPlanDeniedAt: null, inventoryHeldAt: null }),
        },
        confirmComp: {
            where: { status: 'RESERVED' },
            data: () => ({ status: 'ACTIVE', isPaymentPlanRequested: false, paymentPlanDeniedAt: null, inventoryHeldAt: null }),
        },
        // An ACTIVE row with a hold is off-diagram (I1); only the reconciler's heal takes it.
        releaseStrandedHold: { where: { status: 'ACTIVE', inventoryHeldAt: { not: null } }, data: () => ({ inventoryHeldAt: null }) },
    },
    events: {
        apply: { steps: ['requestFlag', 'takeHold'], from: ['PENDING_UNPAID', 'PENDING_HOLD_FAILED'], to: 'PENDING_HELD', actor: 'user' },
        holdFailed: { steps: ['requestWithoutHold'], from: ['PENDING_UNPAID'], to: 'PENDING_HOLD_FAILED', actor: 'user' },
        holdFailedRetry: { steps: ['retryWithoutHold'], from: ['PENDING_HOLD_FAILED'], to: 'PENDING_HOLD_FAILED', actor: 'user' },
        manualHold: { steps: ['manualHold'], from: ['PENDING_HOLD_FAILED'], to: 'PENDING_HELD', actor: 'admin' },
        activateHeld: { steps: ['activateHeld'], from: ['PENDING_HELD', 'PENDING_HELD_DENIED'], to: 'ACTIVE', actor: 'shopify-webhook' },
        activateUnheld: { steps: ['activateUnheld'], from: ['PENDING_UNPAID', 'PENDING_HOLD_FAILED'], to: 'ACTIVE', actor: 'shopify-webhook' },
        approveHeld: { steps: ['approveHeld'], from: ['PENDING_HELD'], to: 'ACTIVE', actor: 'admin' },
        approveUnheld: { steps: ['approveUnheld'], from: ['PENDING_HOLD_FAILED'], to: 'ACTIVE', actor: 'admin' },
        enrollByHandHeld: { steps: ['enrollByHandHeld'], from: ['PENDING_HELD', 'PENDING_HELD_DENIED'], to: 'ACTIVE', actor: 'board/finance' },
        enrollByHandUnheld: { steps: ['enrollByHandUnheld'], from: ['PENDING_UNPAID', 'PENDING_HOLD_FAILED'], to: 'ACTIVE', actor: 'board/finance' },
        denyHeld: { steps: ['denyHeld'], from: ['PENDING_HELD'], to: 'PENDING_HELD_DENIED', actor: 'admin' },
        denyUnheld: { steps: ['denyUnheld'], from: ['PENDING_HOLD_FAILED'], to: 'PENDING_UNPAID', actor: 'admin' },
        withdraw: { steps: ['withdraw', 'releaseWithdrawnHold'], admittedBy: 'withdraw', from: [...PENDING_STATES, 'ACTIVE'], to: 'WITHDRAWN', actor: 'user/admin' },
        reenrollPaid: { steps: ['reenrollPaid'], from: ['WITHDRAWN'], to: 'PENDING_UNPAID', actor: 'user/admin' },
        reenrollComp: { steps: ['reenrollComp'], from: ['WITHDRAWN'], to: 'ACTIVE', actor: 'user/admin' },
        confirmPaid: { steps: ['confirmPaid'], from: ['RESERVED'], to: 'PENDING_UNPAID', actor: 'user' },
        confirmComp: { steps: ['confirmComp'], from: ['RESERVED'], to: 'ACTIVE', actor: 'user' },
        healStrandedHold: { steps: ['releaseStrandedHold'], from: [], to: 'ACTIVE', actor: 'cron' },
    },
    removals: {
        /** A place nobody really took up. */
        remove: { from: [...PENDING_STATES, 'ACTIVE'], actor: 'user/admin', where: { status: { in: ['PENDING', 'ACTIVE'] } } },
        /** A reservation declined, unreserved, moved or released at its deadline. */
        dropReservation: { from: ['RESERVED'], actor: 'user/leader/cron', where: { status: 'RESERVED' } },
    },
});

export type EnrollmentEvent = keyof typeof ENROLLMENT.events;

/** Every row shape the predicates can see: status × held × req × den. */
export function enumerateEnrollmentRows(): EnrollmentRow[] {
    const bools = [false, true];
    return (['PENDING', 'ACTIVE', 'WITHDRAWN', 'RESERVED'] as const).flatMap((status) =>
        bools.flatMap((inventoryHeldAt) =>
            bools.flatMap((isPaymentPlanRequested) =>
                bools.map((paymentPlanDeniedAt) => ({ status, inventoryHeldAt, isPaymentPlanRequested, paymentPlanDeniedAt })),
            ),
        ),
    );
}

// ---- TRANSITIONS ----------------------------------------------------------

/** Every declared state, including the no-row `∅`. */
export type LifecycleState = EnrollmentStateName | '∅';

/** The transition table the machine's creations, events and removals imply. */
export const TRANSITIONS = stepTransitionsOf(ENROLLMENT);

export const LEGACY_TRANSITIONS: readonly (Transition<EnrollmentStateName | 'UNENROLLED'> & { readonly guard?: string })[] = [
    { event: 'T1 enroll(paid)', from: 'UNENROLLED', to: 'PENDING_UNPAID', actor: 'user/admin', guardSite: 'participantEnrollment.ts enrollParticipant → enrollmentCommands.ts enrollPlace — FOR UPDATE capacity lock' },
    { event: 'T2 enroll(comp)', from: 'UNENROLLED', to: 'ACTIVE', actor: 'user/admin', guardSite: 'participantEnrollment.ts enrollParticipant → enrollmentCommands.ts enrollPlace — entry status in same tx' },
    { event: 'T3 apply(−1 ok)', from: 'PENDING_UNPAID', to: 'PENDING_HELD', actor: 'user', guardSite: 'request-payment-plan/route.ts — CAS status:PENDING, held:null', guard: 'apply' },
    { event: 'T3f apply(−1 FAILS)', from: 'PENDING_UNPAID', to: 'PENDING_HOLD_FAILED', actor: 'user', guardSite: 'request-payment-plan/route.ts — hold and −1 roll back together; the request flag is written alone', guard: 'holdFailed' },
    { event: 'T3 apply(retry)', from: 'PENDING_HOLD_FAILED', to: 'PENDING_HELD', actor: 'user', guardSite: 'request-payment-plan/route.ts — same CAS as apply: held:null takes the hold on a retry', guard: 'apply' },
    { event: 'T3m manual-hold', from: 'PENDING_HOLD_FAILED', to: 'PENDING_HELD', actor: 'admin', guardSite: 'finance-ops/payment-plans/manual-hold/route.ts — CAS held:null, req:true → stamp held', guard: 'manualHold' },
    { event: 'T4 activate(payment)', from: 'PENDING_UNPAID', to: 'ACTIVE', actor: 'shopify-webhook', guardSite: 'activateEnrollment.ts — CAS status:PENDING, held:null; nothing held, no +1', guard: 'activateUnheld' },
    { event: 'T4 activate(held)', from: 'PENDING_HELD', to: 'ACTIVE', actor: 'shopify-webhook', guardSite: 'activateEnrollment.ts — CAS status:PENDING, held:{not:null}; +1 compensates the sale', guard: 'activateHeld' },
    { event: 'T4 activate(denied)', from: 'PENDING_HELD_DENIED', to: 'ACTIVE', actor: 'shopify-webhook', guardSite: 'activateEnrollment.ts — CAS status:PENDING, held:{not:null}; +1 compensates the sale', guard: 'activateHeld' },
    { event: 'T4 activate(hold failed)', from: 'PENDING_HOLD_FAILED', to: 'ACTIVE', actor: 'shopify-webhook', guardSite: 'activateEnrollment.ts — CAS status:PENDING, held:null; nothing held, no +1', guard: 'activateUnheld' },
    { event: 'T5 approve', from: 'PENDING_HELD', to: 'ACTIVE', actor: 'admin', guardSite: 'finance-ops/payment-plans/route.ts — CAS req:true,status:PENDING; held→null WITHOUT +1, stamping seatTakenWithoutSaleAt only when a hold was held (T11); COI guard', guard: 'approveHeld' },
    { event: 'T5 approve(no hold)', from: 'PENDING_HOLD_FAILED', to: 'ACTIVE', actor: 'admin', guardSite: 'finance-ops/payment-plans/route.ts — CAS req:true,held:null,status:PENDING; records no seatTakenWithoutSaleAt; COI guard', guard: 'approveUnheld' },
    { event: 'T6 deny', from: 'PENDING_HELD', to: 'PENDING_HELD_DENIED', actor: 'admin', guardSite: 'finance-ops/payment-plans/refuse/route.ts — CAS req:true,status:PENDING; stamp den; COI guard', guard: 'denyHeld' },
    { event: 'T6f deny(no hold)', from: 'PENDING_HOLD_FAILED', to: 'PENDING_UNPAID', actor: 'admin', guardSite: 'finance-ops/payment-plans/refuse/route.ts — CAS req:true,held:null,status:PENDING; clears req, stamps nothing, denial kept in the audit row; COI guard', guard: 'denyUnheld' },
    { event: 'T7 remove(unpaid)', from: 'PENDING_UNPAID', to: 'UNENROLLED', actor: 'user/admin', guardSite: 'participantEnrollment.ts exitParticipant → capacity.ts deleteAndReleaseHold — delete(); cron/pending-participants only reports overdue rows' },
    { event: 'T9 remove', from: 'PENDING_HELD', to: 'UNENROLLED', actor: 'user/admin', guardSite: 'capacity.ts deleteAndReleaseHold — delete() = atomicity boundary; +1 iff held' },
    { event: 'T9 remove(hold failed)', from: 'PENDING_HOLD_FAILED', to: 'UNENROLLED', actor: 'user/admin', guardSite: 'participantEnrollment.ts exitParticipant → capacity.ts deleteAndReleaseHold — delete(); nothing held, no +1' },
    { event: 'T9 remove(denied)', from: 'PENDING_HELD_DENIED', to: 'UNENROLLED', actor: 'user/admin', guardSite: 'participantEnrollment.ts exitParticipant → capacity.ts deleteAndReleaseHold — delete(); +1 iff held' },
    { event: 'T11 remove(comp/approved)', from: 'ACTIVE', to: 'UNENROLLED', actor: 'admin', guardSite: 'capacity.ts deleteAndReleaseHold — delete(); +1 iff seatTakenWithoutSaleAt is set (a paid place returns nothing)' },
    { event: 'T12 withdraw', from: 'ACTIVE', to: 'WITHDRAWN', actor: 'admin', guardSite: 'capacity.ts withdrawParticipant — CAS status:{in:[PENDING,ACTIVE]} → WITHDRAWN, endedAt = atomicity boundary; +1 iff seatTakenWithoutSaleAt is set', guard: 'withdraw' },
    { event: 'T13 withdraw(held)', from: 'PENDING_HELD', to: 'WITHDRAWN', actor: 'user/admin', guardSite: 'capacity.ts withdrawParticipant — same status CAS, then CAS held:{not:null}→null; +1 iff that clears a hold', guard: 'withdraw' },
    { event: 'T13 withdraw(unpaid)', from: 'PENDING_UNPAID', to: 'WITHDRAWN', actor: 'user/admin', guardSite: 'capacity.ts withdrawParticipant — same status CAS; nothing held, no +1', guard: 'withdraw' },
    { event: 'T13 withdraw(hold failed)', from: 'PENDING_HOLD_FAILED', to: 'WITHDRAWN', actor: 'user/admin', guardSite: 'capacity.ts withdrawParticipant — same status CAS; nothing held, no +1', guard: 'withdraw' },
    { event: 'T13 withdraw(denied)', from: 'PENDING_HELD_DENIED', to: 'WITHDRAWN', actor: 'user/admin', guardSite: 'capacity.ts withdrawParticipant — same status CAS, then CAS held:{not:null}→null; +1 iff that clears a hold', guard: 'withdraw' },
    { event: 'T14 re-enroll(paid)', from: 'WITHDRAWN', to: 'PENDING_UNPAID', actor: 'user/admin', guardSite: 'participantEnrollment.ts enrollParticipant → enrollmentCommands.ts reenrollPlace — FOR UPDATE capacity lock; CAS status:WITHDRAWN, resets the last stint\'s fields', guard: 'reenrollPaid' },
    { event: 'T15 re-enroll(comp)', from: 'WITHDRAWN', to: 'ACTIVE', actor: 'user/admin', guardSite: 'participantEnrollment.ts enrollParticipant → enrollmentCommands.ts reenrollPlace — CAS status:WITHDRAWN, resets the last stint\'s fields', guard: 'reenrollComp' },
    { event: 'T16 enroll-by-hand(unpaid)', from: 'PENDING_UNPAID', to: 'ACTIVE', actor: 'board/finance', guardSite: 'participantEnrollment.ts enrollParticipant → enrollByHand.ts — CAS status:PENDING, held:null; outside payment or comp −1 and stamps seatTakenWithoutSaleAt, a matched order counts as T4 under the order lock; COI guard', guard: 'enrollByHandUnheld' },
    { event: 'T16 enroll-by-hand(hold failed)', from: 'PENDING_HOLD_FAILED', to: 'ACTIVE', actor: 'board/finance', guardSite: 'participantEnrollment.ts enrollParticipant → enrollByHand.ts — CAS status:PENDING, held:null; as T16 enroll-by-hand(unpaid)', guard: 'enrollByHandUnheld' },
    { event: 'T16 enroll-by-hand(held)', from: 'PENDING_HELD', to: 'ACTIVE', actor: 'board/finance', guardSite: 'participantEnrollment.ts enrollParticipant → enrollByHand.ts — CAS status:PENDING, held:{not:null}; outside payment or comp keeps the hold\'s −1 as seatTakenWithoutSaleAt, a matched order releases it as T4; COI guard', guard: 'enrollByHandHeld' },
    { event: 'T16 enroll-by-hand(denied)', from: 'PENDING_HELD_DENIED', to: 'ACTIVE', actor: 'board/finance', guardSite: 'participantEnrollment.ts enrollParticipant → enrollByHand.ts — CAS status:PENDING, held:{not:null}; as T16 enroll-by-hand(held)', guard: 'enrollByHandHeld' },
    { event: 'T17 reserve', from: 'UNENROLLED', to: 'RESERVED', actor: 'leader/administrator/board', guardSite: 'reservations/route.ts POST — reservations.ts reservePlaces, FOR UPDATE capacity lock; single or carry-over' },
    { event: 'T18 decline', from: 'RESERVED', to: 'UNENROLLED', actor: 'user', guardSite: 'reservations/[personId]/decline/route.ts → reservations.ts → capacity.ts deleteAndReleaseHold — delete() only:RESERVED; nothing held, no +1' },
    { event: 'T18 unreserve', from: 'RESERVED', to: 'UNENROLLED', actor: 'leader/administrator/board', guardSite: 'reservations/[personId]/route.ts DELETE → reservations.ts → capacity.ts deleteAndReleaseHold — delete() only:RESERVED; nothing held, no +1' },
    { event: 'T18 release', from: 'RESERVED', to: 'UNENROLLED', actor: 'cron', guardSite: 'nightly reservation sweep (rollover step 6) → capacity.ts deleteAndReleaseHold — delete() only:RESERVED past the deadline' },
    { event: 'T19 confirm(paid)', from: 'RESERVED', to: 'PENDING_UNPAID', actor: 'user', guardSite: 'reservations/[personId]/confirm/route.ts → reservations.ts confirmReservation — CAS status:RESERVED; the family\'s enroll checks', guard: 'confirmPaid' },
    { event: 'T19 confirm(comp)', from: 'RESERVED', to: 'ACTIVE', actor: 'user', guardSite: 'reservations/[personId]/confirm/route.ts → reservations.ts confirmReservation — CAS status:RESERVED on a free run', guard: 'confirmComp' },
] as const;
