/**
 * Unit tests for the ProgramParticipant enrollment definition (enrollmentState.ts).
 * Pure — no DB. Value-imports the Prisma enum ONLY here (a test, not the client
 * bundle) for the runtime parity check.
 */
import { ProgramParticipantStatus } from '@/generated/prisma/client';
import {
    STATES,
    classify,
    validate,
    toRow,
    TRANSITIONS,
    ENROLLMENT,
    enumerateEnrollmentRows,
    type EnrollmentRow,
    type LifecycleState,
} from './enrollmentState';
import { assertEnumParity, reachability, type Expect, type Equal } from '@/lib/lifecycle';
import type { FeeHelpRequest } from '@/generated/prisma/client';
import { checkAdmission, matchesWhere } from '@/lib/lifecycle/admission';

const LOCAL_STATUSES = ['PENDING', 'ACTIVE', 'WITHDRAWN', 'RESERVED'] as const;
type Status = (typeof LOCAL_STATUSES)[number];

// A DB-shaped row: nullable timestamps as Date|null, req as a real boolean.
type DbRow = {
    status: Status;
    inventoryHeldAt: Date | null;
    isPaymentPlanRequested: boolean;
    paymentPlanDeniedAt: boolean; // presence, kept boolean for matrix brevity
};

const D = new Date('2026-01-01T00:00:00Z');

function db(status: Status, held: boolean, req: boolean, den: boolean): DbRow {
    return { status, inventoryHeldAt: held ? D : null, isPaymentPlanRequested: req, paymentPlanDeniedAt: den };
}
function row(status: Status, held: boolean, req: boolean, den: boolean): EnrollmentRow {
    return { status, inventoryHeldAt: held, isPaymentPlanRequested: req, paymentPlanDeniedAt: den };
}

// Interpret the subset of Prisma `where` shapes our StateSets emit, so we can
// assert `where` and `has` agree WITHOUT a DB. Shapes: status:{in}, field:null,
// field:{not:null}, field:<boolean>.
function whereMatches(where: Record<string, unknown>, r: DbRow): boolean {
    for (const [k, v] of Object.entries(where)) {
        const val = (r as unknown as Record<string, unknown>)[k];
        if (k === 'status') {
            if (!(v as { in: string[] }).in.includes(val as string)) return false;
        } else if (v === null) {
            const present = val instanceof Date ? true : val === true;
            if (present) return false;
        } else if (typeof v === 'boolean') {
            if (val !== v) return false;
        } else if (v && typeof v === 'object' && (v as { not?: unknown }).not === null) {
            const present = val instanceof Date ? true : val === true;
            if (!present) return false;
        } else {
            throw new Error(`whereMatches: unhandled shape for ${k}: ${JSON.stringify(v)}`);
        }
    }
    return true;
}

// ---- classify: the six legal tuples --------------------------------------

describe('classify — the legal states', () => {
    test('each legal tuple maps to its named state', () => {
        expect(classify(row('PENDING', false, false, false))).toBe('PENDING_UNPAID');
        expect(classify(row('PENDING', false, true, false))).toBe('PENDING_HOLD_FAILED');
        expect(classify(row('PENDING', true, true, false))).toBe('PENDING_HELD');
        expect(classify(row('PENDING', true, false, true))).toBe('PENDING_HELD_DENIED');
        expect(classify(row('ACTIVE', false, false, false))).toBe('ACTIVE');
        expect(classify(row('WITHDRAWN', false, false, false))).toBe('WITHDRAWN');
        expect(classify(row('RESERVED', false, false, false))).toBe('RESERVED');
    });

    test('the two held=null PENDING states classify APART on req', () => {
        expect(classify(row('PENDING', false, false, false))).toBe('PENDING_UNPAID');
        expect(classify(row('PENDING', false, true, false))).toBe('PENDING_HOLD_FAILED');
    });

    test('ACTIVE with vestigial req/den flags is still ACTIVE', () => {
        // held=null is all that matters at ACTIVE; req/den are inert.
        expect(classify(row('ACTIVE', false, true, false))).toBe('ACTIVE');
        expect(classify(row('ACTIVE', false, false, true))).toBe('ACTIVE');
        expect(classify(row('ACTIVE', false, true, true))).toBe('ACTIVE');
    });

    test('off-diagram tuples classify to null', () => {
        expect(classify(row('ACTIVE', true, false, false))).toBeNull(); // I1: held on ACTIVE
        expect(classify(row('WITHDRAWN', true, false, false))).toBeNull(); // I2: held on WITHDRAWN
        expect(classify(row('RESERVED', true, false, false))).toBeNull(); // I2: held on RESERVED
        expect(classify(row('PENDING', false, false, true))).toBeNull(); // I4: den on held=null (unpaid)
        expect(classify(row('PENDING', false, true, true))).toBeNull(); // I4: den on held=null (hold-failed)
        expect(classify(row('PENDING', true, false, false))).toBeNull(); // I3: held, neither awaiting nor denied
        expect(classify(row('PENDING', true, true, true))).toBeNull(); // I3: held, req∧den
    });
});

// ---- validate: I1–I4 --------------------------------------------------------

describe('validate — invariants I1–I4', () => {
    test('the legal tuples validate clean', () => {
        for (const r of [
            row('PENDING', false, false, false),
            row('PENDING', false, true, false),
            row('PENDING', true, true, false),
            row('PENDING', true, false, true),
            row('ACTIVE', false, false, false),
            row('ACTIVE', false, true, true), // vestigial flags, still legal
            row('WITHDRAWN', false, false, false),
            row('WITHDRAWN', false, true, true), // vestigial flags, still legal
            row('RESERVED', false, false, false),
        ]) {
            expect(validate(r)).toBeNull();
        }
    });

    test('I1 — ACTIVE holding a seat', () => {
        expect(validate(row('ACTIVE', true, false, false))).toEqual({ invariant: 'I1' });
    });

    test('I2 — WITHDRAWN holding a seat', () => {
        expect(validate(row('WITHDRAWN', true, false, false))).toEqual({ invariant: 'I2' });
        expect(validate(row('WITHDRAWN', true, true, false))).toEqual({ invariant: 'I2' });
        expect(validate(row('RESERVED', true, false, false))).toEqual({ invariant: 'I2' });
    });

    test('I3 — held + neither awaiting nor denied (and held + both)', () => {
        expect(validate(row('PENDING', true, false, false))).toEqual({ invariant: 'I3' });
        expect(validate(row('PENDING', true, true, true))).toEqual({ invariant: 'I3' });
    });

    test('I4 — denial stamped on a held=null row', () => {
        expect(validate(row('PENDING', false, false, true))).toEqual({ invariant: 'I4' });
        expect(validate(row('PENDING', false, true, true))).toEqual({ invariant: 'I4' });
    });

    test('every off-diagram tuple classify=null also fails validate, and vice versa', () => {
        for (const status of LOCAL_STATUSES) {
            for (const held of [true, false]) {
                for (const req of [true, false]) {
                    for (const den of [true, false]) {
                        const r = row(status, held, req, den);
                        const classified = classify(r) !== null;
                        const valid = validate(r) === null;
                        expect(classified).toBe(valid);
                    }
                }
            }
        }
    });
});

// ---- STATES: where agrees with has across the full matrix -------------------

describe('STATES — where and has derive from one spec (no drift)', () => {
    const names = Object.keys(STATES) as (keyof typeof STATES)[];

    test('where agrees with has on every status × held × req × den row', () => {
        for (const name of names) {
            const set = STATES[name];
            for (const status of LOCAL_STATUSES) {
                for (const held of [true, false]) {
                    for (const req of [true, false]) {
                        for (const den of [true, false]) {
                            const predicate = set.has(row(status, held, req, den));
                            const query = whereMatches(set.where as Record<string, unknown>, db(status, held, req, den));
                            expect(query).toBe(predicate);
                        }
                    }
                }
            }
        }
    });

    test("each STATES[x].has matches exactly the rows classify names x", () => {
        for (const name of names) {
            for (const status of LOCAL_STATUSES) {
                for (const held of [true, false]) {
                    for (const req of [true, false]) {
                        for (const den of [true, false]) {
                            const r = row(status, held, req, den);
                            // has ⟹ classify names this state. (classify may name a
                            // state whose set doesn't `has` it only for the ACTIVE
                            // vestigial cases, which the ACTIVE set intentionally
                            // does NOT gate on req/den — so has ⊆ classify=name.)
                            if (STATES[name].has(r)) expect(classify(r)).toBe(name);
                        }
                    }
                }
            }
        }
    });

    test('the refactored query fragments equal the literals they replaced (behavior-preserving)', () => {
        expect(STATES.PENDING_HELD.where).toEqual({
            status: { in: ['PENDING'] }, inventoryHeldAt: { not: null }, paymentPlanDeniedAt: null, isPaymentPlanRequested: true,
        });
        expect(STATES.PENDING_HOLD_FAILED.where).toEqual({
            status: { in: ['PENDING'] }, inventoryHeldAt: null, paymentPlanDeniedAt: null, isPaymentPlanRequested: true,
        });
        expect(STATES.PENDING_HELD_DENIED.where).toEqual({
            status: { in: ['PENDING'] }, inventoryHeldAt: { not: null }, paymentPlanDeniedAt: { not: null }, isPaymentPlanRequested: false,
        });
        expect(STATES.PENDING_UNPAID.where).toEqual({
            status: { in: ['PENDING'] }, inventoryHeldAt: null, paymentPlanDeniedAt: null, isPaymentPlanRequested: false,
        });
    });
});

// ---- toRow ------------------------------------------------------------------

describe('toRow', () => {
    test('collapses nullable timestamps to presence booleans', () => {
        expect(toRow({ status: 'PENDING', inventoryHeldAt: D, isPaymentPlanRequested: true, paymentPlanDeniedAt: null }))
            .toEqual({ status: 'PENDING', inventoryHeldAt: true, isPaymentPlanRequested: true, paymentPlanDeniedAt: false });
    });
});

// ---- enum parity ------------------------------------------------------------

describe('enum parity', () => {
    test('local union matches the Prisma enum keys at runtime', () => {
        expect(() => assertEnumParity([...LOCAL_STATUSES], ProgramParticipantStatus, 'ProgramParticipantStatus')).not.toThrow();
    });

    test('compile-time parity holds', () => {
        type _P = Expect<Equal<Status, ProgramParticipantStatus>>;
        const ok: _P = true;
        expect(ok).toBe(true);
    });
});

// ---- transitions ------------------------------------------------------------

describe('TRANSITIONS (as data)', () => {
    const ALL: LifecycleState[] = ['∅', 'PENDING_UNPAID', 'PENDING_HOLD_FAILED', 'PENDING_HELD', 'PENDING_HELD_DENIED', 'ACTIVE', 'WITHDRAWN', 'RESERVED'];

    test('every state is reachable from ∅', () => {
        const r = reachability(TRANSITIONS, ALL, ['∅'], ['∅', 'ACTIVE']);
        expect(r.unreachable).toEqual([]);
    });

    test('every edge references declared states only', () => {
        for (const t of TRANSITIONS) {
            expect(ALL).toContain(t.from);
            expect(ALL).toContain(t.to);
        }
    });

    test('a reservation leaves only by removal or confirmation, never by withdrawal', () => {
        const exits = TRANSITIONS.filter((t) => t.from === 'RESERVED').map((t) => t.to).sort();
        expect([...new Set(exits)]).toEqual(['ACTIVE', 'PENDING_UNPAID', '∅']);
        expect(TRANSITIONS.filter((t) => t.to === 'RESERVED').map((t) => t.from)).toEqual(['∅']);
    });
});

// ---- the machine -------------------------------------------------------------

/** The feeHelpRequest the backfill gives a row of this shape. */
const backfilled = (r: EnrollmentRow): FeeHelpRequest => {
    if (r.status !== 'PENDING') return 'NONE';
    if (r.isPaymentPlanRequested) return 'OPEN';
    return r.paymentPlanDeniedAt ? 'DENIED' : 'NONE';
};

/** Every row shape, as the database holds it: nullable timestamps as Date or null. */
const DB_ROWS = enumerateEnrollmentRows().map((r) => ({
    status: r.status,
    inventoryHeldAt: r.inventoryHeldAt ? D : null,
    isPaymentPlanRequested: r.isPaymentPlanRequested,
    paymentPlanDeniedAt: r.paymentPlanDeniedAt ? D : null,
    feeHelpRequest: backfilled(r),
}));

describe('ENROLLMENT', () => {
    test('each admitting filter takes exactly its event\'s from-states, and each removal its own', () => {
        expect(checkAdmission(ENROLLMENT, DB_ROWS)).toEqual([]);
    });

    test('every filter uses only the operators the in-memory check reads', () => {
        const filters = [...Object.values(ENROLLMENT.steps).map((s) => s.where), ...Object.values(ENROLLMENT.removals).map((r) => r.where)];
        for (const where of filters) for (const row of DB_ROWS) expect(() => matchesWhere(row, where)).not.toThrow();
    });

    test('names the same state as classify for every row shape', () => {
        for (const row of DB_ROWS) expect(ENROLLMENT.classify(row)).toBe(classify(toRow(row)));
    });
});
