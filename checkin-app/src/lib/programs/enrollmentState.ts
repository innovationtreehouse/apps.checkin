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
 * a write takes its whole filter from its ENROLLMENT step.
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
    columns: ['status', 'inventoryHeldAt', 'isPaymentPlanRequested', 'paymentPlanDeniedAt', 'feeHelpRequest'],
    statuses: ['PENDING', 'ACTIVE', 'WITHDRAWN', 'RESERVED'],
    states: ['PENDING_UNPAID', 'PENDING_HOLD_FAILED', 'PENDING_HELD', 'PENDING_HELD_DENIED', 'ACTIVE', 'WITHDRAWN', 'RESERVED'],
    classify: (row) => classify(toRow(row)),
    creates: {
        enrollPaid: { to: 'PENDING_UNPAID', actor: 'user/admin', data: () => ({ status: 'PENDING' }) },
        enrollComp: { to: 'ACTIVE', actor: 'user/admin', data: () => ({ status: 'ACTIVE' }) },
        reserve: { to: 'RESERVED', actor: 'leader/administrator/board', data: () => ({ status: 'RESERVED' }) },
    },
    steps: {
        // A denied request, held or not, is never re-flagged: the family follows up with finance instead.
        requestFlag: {
            where: { status: 'PENDING', isPaymentPlanRequested: false, paymentPlanDeniedAt: null, feeHelpRequest: { not: 'DENIED' } },
            data: () => ({ isPaymentPlanRequested: true, feeHelpRequest: 'OPEN' }),
        },
        // A refused place, held or not, never takes a fresh hold.
        takeHold: {
            where: { status: 'PENDING', inventoryHeldAt: null, feeHelpRequest: { in: ['NONE', 'OPEN'] } },
            data: (now) => ({ isPaymentPlanRequested: true, inventoryHeldAt: now, paymentPlanDeniedAt: null, feeHelpRequest: 'OPEN' }),
        },
        requestWithoutHold: {
            where: { status: 'PENDING', inventoryHeldAt: null, isPaymentPlanRequested: false, feeHelpRequest: { not: 'DENIED' } },
            data: () => ({ isPaymentPlanRequested: true, feeHelpRequest: 'OPEN' }),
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
            data: () => ({ status: 'ACTIVE', inventoryHeldAt: null, feeHelpRequest: 'NONE' }),
        },
        activateUnheld: {
            where: { status: 'PENDING', inventoryHeldAt: null },
            data: () => ({ status: 'ACTIVE', inventoryHeldAt: null, feeHelpRequest: 'NONE' }),
        },
        approveHeld: {
            where: { status: 'PENDING', isPaymentPlanRequested: true, inventoryHeldAt: { not: null } },
            data: () => ({ status: 'ACTIVE', isPaymentPlanRequested: false, inventoryHeldAt: null, feeHelpRequest: 'NONE' }),
        },
        approveUnheld: {
            where: { status: 'PENDING', isPaymentPlanRequested: true, inventoryHeldAt: null },
            data: () => ({ status: 'ACTIVE', isPaymentPlanRequested: false, inventoryHeldAt: null, feeHelpRequest: 'NONE' }),
        },
        enrollByHandHeld: {
            where: { status: 'PENDING', inventoryHeldAt: { not: null } },
            data: () => ({ status: 'ACTIVE', isPaymentPlanRequested: false, inventoryHeldAt: null, feeHelpRequest: 'NONE' }),
        },
        enrollByHandUnheld: {
            where: { status: 'PENDING', inventoryHeldAt: null },
            data: () => ({ status: 'ACTIVE', isPaymentPlanRequested: false, inventoryHeldAt: null, feeHelpRequest: 'NONE' }),
        },
        denyHeld: {
            where: { status: 'PENDING', isPaymentPlanRequested: true, inventoryHeldAt: { not: null } },
            data: (now) => ({ isPaymentPlanRequested: false, paymentPlanDeniedAt: now, feeHelpRequest: 'DENIED' }),
        },
        // The old flags read as an ordinary unpaid claim; only feeHelpRequest records the refusal.
        denyUnheld: {
            where: { status: 'PENDING', isPaymentPlanRequested: true, inventoryHeldAt: null },
            data: () => ({ isPaymentPlanRequested: false, feeHelpRequest: 'DENIED' }),
        },
        // A reservation is removed outright, never withdrawn. One statement, so the row never rests withdrawn and held.
        withdraw: {
            where: { status: { in: ['PENDING', 'ACTIVE'] } },
            data: () => ({ status: 'WITHDRAWN', inventoryHeldAt: null, feeHelpRequest: 'NONE' }),
        },
        reenrollPaid: {
            where: { status: 'WITHDRAWN' },
            data: () => ({ status: 'PENDING', isPaymentPlanRequested: false, paymentPlanDeniedAt: null, inventoryHeldAt: null, feeHelpRequest: 'NONE' }),
        },
        reenrollComp: {
            where: { status: 'WITHDRAWN' },
            data: () => ({ status: 'ACTIVE', isPaymentPlanRequested: false, paymentPlanDeniedAt: null, inventoryHeldAt: null, feeHelpRequest: 'NONE' }),
        },
        confirmPaid: {
            where: { status: 'RESERVED' },
            data: () => ({ status: 'PENDING', isPaymentPlanRequested: false, paymentPlanDeniedAt: null, inventoryHeldAt: null, feeHelpRequest: 'NONE' }),
        },
        confirmComp: {
            where: { status: 'RESERVED' },
            data: () => ({ status: 'ACTIVE', isPaymentPlanRequested: false, paymentPlanDeniedAt: null, inventoryHeldAt: null, feeHelpRequest: 'NONE' }),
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
        withdraw: { steps: ['withdraw'], from: [...PENDING_STATES, 'ACTIVE'], to: 'WITHDRAWN', actor: 'user/admin' },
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

