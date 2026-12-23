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
import type { FeeHelpRequest as PrismaFeeHelpRequest, Prisma, ProgramParticipantStatus as PrismaStatus } from '@/generated/prisma/client';

/** Local status union — the trunk `status` column. `∅` (no row) is not a status
 *  value; it appears only in the transition table. */
export type ProgramParticipantStatus = 'PENDING' | 'ACTIVE' | 'WITHDRAWN' | 'RESERVED';

/** Where a place's scholarship or payment-plan ask stands; NONE unless the place awaits payment. */
export type FeeHelpRequest = 'NONE' | 'OPEN' | 'DENIED';

// Parity: fails to compile if a schema enum and its union diverge.
// The runtime twin (assertEnumParity) lives in the unit test.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _Parity = Expect<Equal<[ProgramParticipantStatus, FeeHelpRequest], [PrismaStatus, PrismaFeeHelpRequest]>>;

type Where = Prisma.ProgramParticipantWhereInput;

/**
 * The row shape the client-safe predicates see: the hold's timestamp collapsed to a
 * PRESENCE boolean (keep `Date | null` out of the predicate). Map a DB
 * row with `toRow` below.
 */
export type EnrollmentRow = {
    status: ProgramParticipantStatus;
    inventoryHeldAt: boolean;
    feeHelpRequest: FeeHelpRequest;
};

/** Collapse a persisted row's hold to the presence boolean the definition consumes. Client-safe. */
export function toRow(db: {
    status: ProgramParticipantStatus;
    inventoryHeldAt: Date | null;
    feeHelpRequest: FeeHelpRequest;
}): EnrollmentRow {
    return {
        status: db.status,
        inventoryHeldAt: db.inventoryHeldAt !== null,
        feeHelpRequest: db.feeHelpRequest,
    };
}

// ---- STATES table ------------------------------------------------------
// held = inventoryHeldAt (nullable TIMESTAMP → `flags`/presence);
// ask  = feeHelpRequest (enum column → `equals`/value).

const mk = defineStateSet<Where>();

export const STATES = {
    /** PENDING, held=null, ask=NONE. Plain checkout, 7-day non-payment clock. */
    PENDING_UNPAID: mk({
        statuses: ['PENDING'] as const,
        flags: { inventoryHeldAt: false },
        equals: { feeHelpRequest: 'NONE' },
    }),
    /** PENDING, held=null, ask=OPEN. Apply-time −1 failed → no seat held; the board
     *  finishes it (reconciliation queue), and the non-payment sweep skips it. */
    PENDING_HOLD_FAILED: mk({
        statuses: ['PENDING'] as const,
        flags: { inventoryHeldAt: false },
        equals: { feeHelpRequest: 'OPEN' },
    }),
    /** PENDING, held=null, ask=DENIED. Refused with no seat held: on the non-payment
     *  clock like PENDING_UNPAID, but it cannot ask again. */
    PENDING_DENIED: mk({
        statuses: ['PENDING'] as const,
        flags: { inventoryHeldAt: false },
        equals: { feeHelpRequest: 'DENIED' },
    }),
    /** PENDING, held=set, ask=OPEN. Applied, seat held, awaiting finance. */
    PENDING_HELD: mk({
        statuses: ['PENDING'] as const,
        flags: { inventoryHeldAt: true },
        equals: { feeHelpRequest: 'OPEN' },
    }),
    /** PENDING, held=set, ask=DENIED. Denied, seat still held. */
    PENDING_HELD_DENIED: mk({
        statuses: ['PENDING'] as const,
        flags: { inventoryHeldAt: true },
        equals: { feeHelpRequest: 'DENIED' },
    }),
    /** ACTIVE, held=null, ask=NONE. */
    ACTIVE: mk({
        statuses: ['ACTIVE'] as const,
        flags: { inventoryHeldAt: false },
        equals: { feeHelpRequest: 'NONE' },
    }),
    /** WITHDRAWN, held=null, ask=NONE, endedAt set. The row stays as history of a
     *  person who took part and left; re-enrollment reactivates it. */
    WITHDRAWN: mk({
        statuses: ['WITHDRAWN'] as const,
        flags: { inventoryHeldAt: false },
        equals: { feeHelpRequest: 'NONE' },
    }),
    /** RESERVED, held=null, ask=NONE. A leader holds the seat until the family confirms;
     *  nothing is owed, so no checkout, hold or payment-plan guard admits it. */
    RESERVED: mk({
        statuses: ['RESERVED'] as const,
        flags: { inventoryHeldAt: false },
        equals: { feeHelpRequest: 'NONE' },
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
    | 'PENDING_DENIED'
    | 'PENDING_HELD'
    | 'PENDING_HELD_DENIED'
    | 'ACTIVE'
    | 'WITHDRAWN'
    | 'RESERVED';

/**
 * Name the row's legal state, or `null` if it is off-diagram. The database's CHECK
 * constraints refuse every off-diagram row. Total over the status union: adding a
 * status value fails to compile until handled (assertNever default).
 */
export function classify(row: EnrollmentRow): EnrollmentStateName | null {
    switch (row.status) {
        case 'ACTIVE':
        case 'WITHDRAWN':
        case 'RESERVED':
            return row.inventoryHeldAt || row.feeHelpRequest !== 'NONE' ? null : row.status;
        case 'PENDING':
            switch (row.feeHelpRequest) {
                case 'NONE':
                    return row.inventoryHeldAt ? null : 'PENDING_UNPAID';
                case 'OPEN':
                    return row.inventoryHeldAt ? 'PENDING_HELD' : 'PENDING_HOLD_FAILED';
                case 'DENIED':
                    return row.inventoryHeldAt ? 'PENDING_HELD_DENIED' : 'PENDING_DENIED';
                default:
                    return assertNever(row.feeHelpRequest);
            }
        default:
            return assertNever(row.status);
    }
}

// ---- validate (invariants) -----------------------------------------------

const INVARIANTS: readonly Invariant<EnrollmentRow>[] = [
    // I1 — ACTIVE ⟹ held = null. The money invariant (a −1 that never comes back).
    { name: 'I1', holds: (r) => r.status !== 'ACTIVE' || !r.inventoryHeldAt },
    // I2 — held ≠ null ⟹ status = PENDING. Corollary of I1.
    { name: 'I2', holds: (r) => !r.inventoryHeldAt || r.status === 'PENDING' },
    // I3 — held ⟹ an ask, open or denied, took the hold.
    { name: 'I3', holds: (r) => !r.inventoryHeldAt || r.feeHelpRequest !== 'NONE' },
    // An ask exists only on a place awaiting payment.
    { name: 'ask-is-pending', holds: (r) => r.feeHelpRequest === 'NONE' || r.status === 'PENDING' },
];

/** Return `{ invariant }` for the first violated invariant, or null when clean. */
export const validate = defineValidator(INVARIANTS);

// ---- ENROLLMENT (the machine) ---------------------------------------------

const PENDING_STATES = ['PENDING_UNPAID', 'PENDING_HOLD_FAILED', 'PENDING_DENIED', 'PENDING_HELD', 'PENDING_HELD_DENIED'] as const;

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
    states: [...PENDING_STATES, 'ACTIVE', 'WITHDRAWN', 'RESERVED'],
    classify: (row) => classify(toRow(row)),
    creates: {
        enrollPaid: { to: 'PENDING_UNPAID', actor: 'user/admin', data: () => ({ status: 'PENDING' }) },
        enrollComp: { to: 'ACTIVE', actor: 'user/admin', data: () => ({ status: 'ACTIVE' }) },
        reserve: { to: 'RESERVED', actor: 'leader/administrator/board', data: () => ({ status: 'RESERVED' }) },
    },
    // Every filter reads feeHelpRequest; every write also sets the two flags it replaces,
    // which the previous release still reads while a deploy drains.
    steps: {
        // A denied request, held or not, is never re-flagged: the family follows up with finance instead.
        requestFlag: {
            where: { status: 'PENDING', feeHelpRequest: 'NONE' },
            data: () => ({ isPaymentPlanRequested: true, feeHelpRequest: 'OPEN' }),
        },
        // A refused place, held or not, never takes a fresh hold.
        takeHold: {
            where: { status: 'PENDING', inventoryHeldAt: null, feeHelpRequest: { in: ['NONE', 'OPEN'] } },
            data: (now) => ({ isPaymentPlanRequested: true, inventoryHeldAt: now, paymentPlanDeniedAt: null, feeHelpRequest: 'OPEN' }),
        },
        requestWithoutHold: {
            where: { status: 'PENDING', inventoryHeldAt: null, feeHelpRequest: 'NONE' },
            data: () => ({ isPaymentPlanRequested: true, feeHelpRequest: 'OPEN' }),
        },
        retryWithoutHold: {
            where: { status: 'PENDING', inventoryHeldAt: null, feeHelpRequest: 'OPEN' },
            data: () => ({ isPaymentPlanRequested: true, feeHelpRequest: 'OPEN' }),
        },
        manualHold: {
            where: { status: 'PENDING', inventoryHeldAt: null, feeHelpRequest: 'OPEN' },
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
            where: { status: 'PENDING', feeHelpRequest: 'OPEN', inventoryHeldAt: { not: null } },
            data: () => ({ status: 'ACTIVE', isPaymentPlanRequested: false, inventoryHeldAt: null, feeHelpRequest: 'NONE' }),
        },
        approveUnheld: {
            where: { status: 'PENDING', feeHelpRequest: 'OPEN', inventoryHeldAt: null },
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
            where: { status: 'PENDING', feeHelpRequest: 'OPEN', inventoryHeldAt: { not: null } },
            data: (now) => ({ isPaymentPlanRequested: false, paymentPlanDeniedAt: now, feeHelpRequest: 'DENIED' }),
        },
        // Stamps no paymentPlanDeniedAt: the old flags read as an ordinary unpaid claim.
        denyUnheld: {
            where: { status: 'PENDING', feeHelpRequest: 'OPEN', inventoryHeldAt: null },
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
        activateUnheld: { steps: ['activateUnheld'], from: ['PENDING_UNPAID', 'PENDING_HOLD_FAILED', 'PENDING_DENIED'], to: 'ACTIVE', actor: 'shopify-webhook' },
        approveHeld: { steps: ['approveHeld'], from: ['PENDING_HELD'], to: 'ACTIVE', actor: 'admin' },
        approveUnheld: { steps: ['approveUnheld'], from: ['PENDING_HOLD_FAILED'], to: 'ACTIVE', actor: 'admin' },
        enrollByHandHeld: { steps: ['enrollByHandHeld'], from: ['PENDING_HELD', 'PENDING_HELD_DENIED'], to: 'ACTIVE', actor: 'board/finance' },
        enrollByHandUnheld: { steps: ['enrollByHandUnheld'], from: ['PENDING_UNPAID', 'PENDING_HOLD_FAILED', 'PENDING_DENIED'], to: 'ACTIVE', actor: 'board/finance' },
        denyHeld: { steps: ['denyHeld'], from: ['PENDING_HELD'], to: 'PENDING_HELD_DENIED', actor: 'admin' },
        denyUnheld: { steps: ['denyUnheld'], from: ['PENDING_HOLD_FAILED'], to: 'PENDING_DENIED', actor: 'admin' },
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

/** Every row shape the column types allow: status × held × ask. */
export function enumerateEnrollmentRows(): EnrollmentRow[] {
    return (['PENDING', 'ACTIVE', 'WITHDRAWN', 'RESERVED'] as const).flatMap((status) =>
        [false, true].flatMap((inventoryHeldAt) =>
            (['NONE', 'OPEN', 'DENIED'] as const).map((feeHelpRequest) => ({ status, inventoryHeldAt, feeHelpRequest })),
        ),
    );
}

// ---- TRANSITIONS ----------------------------------------------------------

/** Every declared state, including the no-row `∅`. */
export type LifecycleState = EnrollmentStateName | '∅';

/** The transition table the machine's creations, events and removals imply. */
export const TRANSITIONS = stepTransitionsOf(ENROLLMENT);

