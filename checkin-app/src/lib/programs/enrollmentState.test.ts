/**
 * Unit tests for the ProgramParticipant enrollment definition (enrollmentState.ts).
 * Pure — no DB. Value-imports the Prisma enums ONLY here (a test, not the client
 * bundle) for the runtime parity check.
 */
import { FeeHelpRequest, ProgramParticipantStatus } from '@/generated/prisma/client';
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
import { checkAdmission, matchesWhere } from '@/lib/lifecycle/admission';

const LOCAL_STATUSES = ['PENDING', 'ACTIVE', 'WITHDRAWN', 'RESERVED'] as const;
type Status = (typeof LOCAL_STATUSES)[number];

const ASKS = ['NONE', 'OPEN', 'DENIED'] as const;
type Ask = (typeof ASKS)[number];

const D = new Date('2026-01-01T00:00:00Z');

function row(status: Status, held: boolean, ask: Ask): EnrollmentRow {
    return { status, inventoryHeldAt: held, feeHelpRequest: ask };
}

/** The row as the database holds it: the hold as Date or null. */
const dbShape = (r: EnrollmentRow) => ({ ...r, inventoryHeldAt: r.inventoryHeldAt ? D : null });

// ---- classify: the eight legal shapes ---------------------------------------

const LEGAL: [EnrollmentRow, string][] = [
    [row('PENDING', false, 'NONE'), 'PENDING_UNPAID'],
    [row('PENDING', false, 'OPEN'), 'PENDING_HOLD_FAILED'],
    [row('PENDING', false, 'DENIED'), 'PENDING_DENIED'],
    [row('PENDING', true, 'OPEN'), 'PENDING_HELD'],
    [row('PENDING', true, 'DENIED'), 'PENDING_HELD_DENIED'],
    [row('ACTIVE', false, 'NONE'), 'ACTIVE'],
    [row('WITHDRAWN', false, 'NONE'), 'WITHDRAWN'],
    [row('RESERVED', false, 'NONE'), 'RESERVED'],
];

describe('classify', () => {
    test('names the eight legal shapes and no other', () => {
        const named = enumerateEnrollmentRows().flatMap((r) => (classify(r) === null ? [] : [[r, classify(r)]]));
        expect(enumerateEnrollmentRows()).toHaveLength(24);
        expect(named).toHaveLength(LEGAL.length);
        expect(named).toEqual(expect.arrayContaining(LEGAL));
    });
});

// ---- validate ---------------------------------------------------------------

describe('validate', () => {
    test.each([
        ['I1', row('ACTIVE', true, 'NONE')],
        ['I2', row('WITHDRAWN', true, 'NONE')],
        ['I2', row('RESERVED', true, 'OPEN')],
        ['I3', row('PENDING', true, 'NONE')],
        ['ask-is-pending', row('ACTIVE', false, 'OPEN')],
        ['ask-is-pending', row('WITHDRAWN', false, 'DENIED')],
    ])('%s names %o', (invariant, r) => {
        expect(validate(r)).toEqual({ invariant });
    });

    test('a shape has a name exactly when it breaks no invariant', () => {
        for (const r of enumerateEnrollmentRows()) expect(classify(r) !== null).toBe(validate(r) === null);
    });
});

// ---- STATES: where agrees with has across the full matrix -------------------

describe('STATES — where and has derive from one spec (no drift)', () => {
    const names = Object.keys(STATES) as (keyof typeof STATES)[];

    test('where, has and classify agree on every status × held × ask row', () => {
        for (const name of names) {
            for (const r of enumerateEnrollmentRows()) {
                expect(STATES[name].has(r)).toBe(classify(r) === name);
                expect(matchesWhere(dbShape(r), STATES[name].where)).toBe(classify(r) === name);
            }
        }
    });

    test('the query fragments the routes read by', () => {
        expect(STATES.PENDING_UNPAID.where).toEqual({ status: { in: ['PENDING'] }, inventoryHeldAt: null, feeHelpRequest: 'NONE' });
        expect(STATES.PENDING_HOLD_FAILED.where).toEqual({ status: { in: ['PENDING'] }, inventoryHeldAt: null, feeHelpRequest: 'OPEN' });
        expect(STATES.PENDING_DENIED.where).toEqual({ status: { in: ['PENDING'] }, inventoryHeldAt: null, feeHelpRequest: 'DENIED' });
        expect(STATES.PENDING_HELD.where).toEqual({ status: { in: ['PENDING'] }, inventoryHeldAt: { not: null }, feeHelpRequest: 'OPEN' });
        expect(STATES.PENDING_HELD_DENIED.where).toEqual({ status: { in: ['PENDING'] }, inventoryHeldAt: { not: null }, feeHelpRequest: 'DENIED' });
    });
});

// ---- toRow ------------------------------------------------------------------

describe('toRow', () => {
    test('collapses the hold to a presence boolean and keeps the ask', () => {
        expect(toRow({ status: 'PENDING', inventoryHeldAt: D, feeHelpRequest: 'OPEN' }))
            .toEqual({ status: 'PENDING', inventoryHeldAt: true, feeHelpRequest: 'OPEN' });
    });
});

// ---- enum parity ------------------------------------------------------------

describe('enum parity', () => {
    test('local unions match the Prisma enum keys at runtime', () => {
        expect(() => assertEnumParity([...LOCAL_STATUSES], ProgramParticipantStatus, 'ProgramParticipantStatus')).not.toThrow();
        expect(() => assertEnumParity([...ASKS], FeeHelpRequest, 'FeeHelpRequest')).not.toThrow();
    });

    test('compile-time parity holds', () => {
        type _P = Expect<Equal<Status, ProgramParticipantStatus>>;
        const ok: _P = true;
        expect(ok).toBe(true);
    });
});

// ---- transitions ------------------------------------------------------------

describe('TRANSITIONS (as data)', () => {
    const ALL: LifecycleState[] = ['∅', 'PENDING_UNPAID', 'PENDING_HOLD_FAILED', 'PENDING_DENIED', 'PENDING_HELD', 'PENDING_HELD_DENIED', 'ACTIVE', 'WITHDRAWN', 'RESERVED'];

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

/** Every row shape as the database holds it, with the old flags a write leaves beside it. */
const DB_ROWS = enumerateEnrollmentRows().map((r) => ({
    ...dbShape(r),
    isPaymentPlanRequested: r.feeHelpRequest === 'OPEN',
    paymentPlanDeniedAt: r.feeHelpRequest === 'DENIED' && r.inventoryHeldAt ? D : null,
}));

describe('ENROLLMENT', () => {
    test('each admitting filter takes exactly its event\'s from-states, and each removal its own', () => {
        expect(checkAdmission(ENROLLMENT, DB_ROWS)).toEqual([]);
    });

    test('every filter uses only the operators the in-memory check reads', () => {
        const filters = [...Object.values(ENROLLMENT.steps).map((s) => s.where), ...Object.values(ENROLLMENT.removals).map((r) => r.where)];
        for (const where of filters) for (const row of DB_ROWS) expect(() => matchesWhere(row, where)).not.toThrow();
    });

    test('no filter reads the flags feeHelpRequest replaces', () => {
        const filters = [...Object.values(ENROLLMENT.steps), ...Object.values(ENROLLMENT.removals)].map((s) => JSON.stringify(s.where));
        for (const where of filters) expect(where).not.toMatch(/isPaymentPlanRequested|paymentPlanDeniedAt/);
    });

    test('every step that writes the ask keeps the old flags in step with it', () => {
        for (const { data } of Object.values(ENROLLMENT.steps)) {
            const written = data(D);
            if (written.feeHelpRequest === 'OPEN') expect(written.isPaymentPlanRequested).toBe(true);
            if (written.feeHelpRequest === 'DENIED') expect(written.isPaymentPlanRequested).toBe(false);
        }
    });

    test('names the same state as classify for every row shape', () => {
        for (const row of DB_ROWS) expect(ENROLLMENT.classify(row)).toBe(classify(toRow(row)));
    });
});
