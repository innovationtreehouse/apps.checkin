/**
 * @jest-environment node
 */
/**
 * Unit tests for the membership lifecycle definition (lib/membership/lifecycle).
 * Pure — no DB. Proves the anti-drift guarantees:
 *   - awaitingBgReview.has (client predicate) ≡ awaitingBgReview.where (server
 *     Prisma fragment) across the full status × flags matrix;
 *   - grantableApplicationWhere / settledThisCycleWhere emit the exact fragments the
 *     route + guard + sweep consume;
 *   - isLegalTransition covers the machine’s edges; reachability flags the legacy
 *     RENEWAL_PENDING_BG as unreachable;
 *   - the local ProcessStatus/ProcessKind unions stay in lockstep with the Prisma
 *     enums (value-based assertEnumParity here; type-only Expect<Equal> in-module).
 */
import {
    OrgMembershipProcessStatus,
    OrgMembershipProcessKind,
} from '@/generated/prisma/client';
import {
    awaitingBgReview,
    grantableApplicationWhere,
    settledThisCycleWhere, handledThisCycleWhere,
    IN_FLIGHT_INITIAL,
    IN_FLIGHT_RENEWAL,
    PAYMENT_BASIS_AUDITED_STATUSES,
    RENEWAL_UNDERWAY,
    LEGACY_STATUSES,
    classify,
    validate,
    isLegalTransition,
    TRANSITIONS,
    ALL_STATUSES,
    ALL_KINDS,
    ARCHIVABLE_STATUSES,
    CLOSABLE_STATUSES,
    HOUSEHOLD_CLOSABLE_STATUSES,
    REFUND_LANDS_IN,
    refundLandsIn,
    isStoredStatus,
    refundableApplication,
    RESTORABLE_STATUSES,
    LEGACY_REOPEN_STATUSES,
    openProcess,
    INITIAL_STATES,
    type ProcessKind,
    type ProcessStatus,
    asHouseholdProcess,
    householdYear,
    DERIVED_ONLY_STATUSES,
} from '@/lib/membership/lifecycle';
import { assertEnumParity, reachability } from '@/lib/lifecycle';

// ── awaitingBgReview — has ≡ where on the full matrix ───────────────────

/**
 * Interpret awaitingBgReview.where against a row — the server-side semantics — so
 * we can assert it agrees with the client-side `has` for EVERY combination.
 */
function whereMatches(row: { kind: ProcessKind; status: ProcessStatus; bgConsentAt: boolean; bgClearedAt: boolean }): boolean {
    const w = awaitingBgReview.where as { kind: string; status: { in: string[] }; bgConsentAt: { not: null }; bgClearedAt: null };
    return row.kind === w.kind && w.status.in.includes(row.status) && row.bgConsentAt && !row.bgClearedAt;
}

describe('awaitingBgReview', () => {
    test('has ≡ where across kind × status × bgConsentAt × bgClearedAt', () => {
        for (const kind of ALL_KINDS) {
            for (const status of ALL_STATUSES) {
                for (const bgConsentAt of [true, false]) {
                    for (const bgClearedAt of [true, false]) {
                        const row = { kind, status, bgConsentAt, bgClearedAt };
                        expect(awaitingBgReview.has(row)).toBe(whereMatches(row));
                    }
                }
            }
        }
    });

    test('lists only a check review waiting with consent, never a household application', () => {
        expect(awaitingBgReview.has({ kind: 'PERSON_BG', status: 'PENDING_BG_REVIEW', bgConsentAt: true, bgClearedAt: false })).toBe(true);
        expect(awaitingBgReview.has({ kind: 'PERSON_BG', status: 'PENDING_BG_REVIEW', bgConsentAt: false, bgClearedAt: false })).toBe(false);
        expect(awaitingBgReview.has({ kind: 'PERSON_BG', status: 'PENDING_BG_REVIEW', bgConsentAt: true, bgClearedAt: true })).toBe(false);
        expect(awaitingBgReview.has({ kind: 'PERSON_BG', status: 'BLOCKED', bgConsentAt: true, bgClearedAt: false })).toBe(false);
        for (const kind of ['INITIAL', 'RENEWAL'] as const) {
            for (const status of ['PENDING_BG_REVIEW', 'PENDING_PAYMENT', 'PENDING_BG_CLEARANCE', 'RENEWAL_PENDING_BG'] as const) {
                expect(awaitingBgReview.has({ kind, status, bgConsentAt: true, bgClearedAt: false })).toBe(false);
            }
        }
    });

    test('where is the reviewer-queue Prisma fragment', () => {
        expect(awaitingBgReview.where).toEqual({ kind: 'PERSON_BG', status: { in: ['PENDING_BG_REVIEW'] }, bgConsentAt: { not: null }, bgClearedAt: null });
    });
});

// ── renewal where builders ────────────────────────────────────────

describe('grantableApplicationWhere / settledThisCycleWhere', () => {
    test('grantableApplicationWhere = joining or renewing at payment, NOT bg-gated', () => {
        expect(grantableApplicationWhere).toEqual({ kind: { in: ['INITIAL', 'RENEWAL'] }, status: 'PENDING_PAYMENT' });
    });

    test('settledThisCycleWhere (money) is kind-agnostic: ACTIVE or paid-awaiting-clearance', () => {
        // A family that joins during the renewal window (INITIAL) buys the coming
        // year exactly as a renewer does, so no kind clause. Paid and waiting on the
        // board's clearance is settled money too. ARCHIVED (closed) is unpaid by rule
        // and must not extend a horizon.
        expect(settledThisCycleWhere(2026)).toEqual({
            OR: [
                { status: 'ACTIVE' },
                { status: { in: ['PENDING_BG_CLEARANCE'] }, paidAt: { not: null } },
            ],
            appliesToYear: 2026,
        });
    });

    test('handledThisCycleWhere (sweep) additionally counts ARCHIVED — board already closed this cycle', () => {
        const windowStart = new Date('2026-06-01T00:00:00.000Z');
        expect(handledThisCycleWhere(2026, windowStart)).toEqual({
            OR: [
                { status: 'ACTIVE', appliesToYear: 2026 },
                { status: 'ARCHIVED', stageEnteredAt: { gte: windowStart } },
            ],
        });
    });

    test('no live year matches no row, never the rows with no year', () => {
        expect(settledThisCycleWhere(null).appliesToYear).toEqual({ in: [] });
        expect(handledThisCycleWhere(null, new Date(0)).OR).toContainEqual({ status: 'ACTIVE', appliesToYear: { in: [] } });
    });
});

// ── in-flight lists ────────────────────────────────────────────────────

describe('IN_FLIGHT lists', () => {
    test('INITIAL is the 5 open INITIAL statuses', () => {
        expect(IN_FLIGHT_INITIAL).toEqual([
            'INTAKE',
            'PENDING_EXTERNAL_ACTION',
            'PENDING_BG_REVIEW',
            'PENDING_PAYMENT',
            'PENDING_BG_CLEARANCE',
        ]);
    });

    test('RENEWAL is the 6 open RENEWAL statuses incl. legacy RENEWAL_PENDING_BG', () => {
        expect(new Set(IN_FLIGHT_RENEWAL)).toEqual(
            new Set([
                'PENDING_RENEWAL',
                'PENDING_EXTERNAL_ACTION',
                'PENDING_BG_REVIEW',
                'PENDING_PAYMENT',
                'PENDING_BG_CLEARANCE',
                'RENEWAL_PENDING_BG',
            ]),
        );
        expect(IN_FLIGHT_RENEWAL).toContain('RENEWAL_PENDING_BG');
        expect(LEGACY_STATUSES).toEqual(['RENEWAL_PENDING_BG']);
        // legacy is never in the INITIAL set
        expect(IN_FLIGHT_INITIAL).not.toContain('RENEWAL_PENDING_BG');
    });
});

// ── classify / validate ────────────────────────────────────────────────────────

const flags = { kind: 'INITIAL', contractSignedAt: false, bgConsentAt: false, bgClearedAt: false, paidAt: false } as const;

describe('classify', () => {
    test('names on-diagram rows by status', () => {
        expect(classify({ ...flags, status: 'PENDING_PAYMENT' })).toBe('PENDING_PAYMENT');
        expect(classify({ ...flags, status: 'ACTIVE', bgClearedAt: true })).toBe('ACTIVE');
        expect(classify({ ...flags, status: 'ARCHIVED' })).toBe('ARCHIVED');
    });

    test('returns null for off-diagram flag combinations', () => {
        expect(classify({ ...flags, status: 'INTAKE', paidAt: true })).toBeNull(); // paid before external
        expect(classify({ ...flags, status: 'ACTIVE', bgClearedAt: false })).toBeNull(); // active must be cleared
    });

    test('an ACTIVE PERSON_AGREEMENT is on-diagram without a clearance', () => {
        expect(classify({ ...flags, kind: 'PERSON_AGREEMENT', status: 'ACTIVE' })).toBe('ACTIVE');
    });
});

describe('validate', () => {
    test('clean rows validate null', () => {
        expect(validate({ ...flags, status: 'ACTIVE', bgClearedAt: true })).toBeNull();
        expect(validate({ ...flags, status: 'INTAKE' })).toBeNull();
    });
    test('flags the violated invariant', () => {
        expect(validate({ ...flags, status: 'INTAKE', paidAt: true })).toEqual({ invariant: 'intake-is-unpaid' });
        expect(validate({ ...flags, status: 'ACTIVE', bgClearedAt: false })).toEqual({ invariant: 'active-is-bg-cleared' });
    });
    test('active-is-bg-cleared is the MEMBERSHIP convergence, and holds for the other kinds', () => {
        // The individual agreement completes on the signature alone (the machine's own
        // PENDING_EXTERNAL_ACTION→ACTIVE edge, kind PERSON_AGREEMENT) — it has no
        // payment and no check to converge, so no clearance stamp is owed.
        expect(validate({ ...flags, kind: 'PERSON_AGREEMENT', status: 'ACTIVE' })).toBeNull();
        // PERSON_BG does clear before it activates, so nothing is relaxed for it — it is
        // NOT in SETTLES_ON_SIGNATURE, and this fails the moment someone puts it there.
        expect(validate({ ...flags, kind: 'PERSON_BG', status: 'ACTIVE' })).toEqual({ invariant: 'active-is-bg-cleared' });
        expect(validate({ ...flags, kind: 'RENEWAL', status: 'ACTIVE' })).toEqual({ invariant: 'active-is-bg-cleared' });
    });
});

// ── transitions ───────────────────────────────────────────────────────────────────────────────────

describe('isLegalTransition covers the declared edges', () => {
    test('accepts declared spine edges', () => {
        expect(isLegalTransition('INTAKE', 'PENDING_EXTERNAL_ACTION')).toBe(true);
        expect(isLegalTransition('PENDING_RENEWAL', 'PENDING_EXTERNAL_ACTION')).toBe(true);
        expect(isLegalTransition('PENDING_EXTERNAL_ACTION', 'PENDING_PAYMENT')).toBe(true);
        expect(isLegalTransition('PENDING_PAYMENT', 'ACTIVE')).toBe(true);
        expect(isLegalTransition('PENDING_PAYMENT', 'PENDING_BG_CLEARANCE')).toBe(true);
        expect(isLegalTransition('PENDING_BG_REVIEW', 'PENDING_PAYMENT')).toBe(true);
        expect(isLegalTransition('PENDING_BG_CLEARANCE', 'ACTIVE')).toBe(true);
    });

    test('accepts BLOCKED transitions (reject, then back to review by a reset or the rejector changing to approve)', () => {
        expect(isLegalTransition('PENDING_BG_REVIEW', 'BLOCKED')).toBe(true);
        expect(isLegalTransition('PENDING_PAYMENT', 'BLOCKED')).toBe(true);
        expect(isLegalTransition('BLOCKED', 'PENDING_PAYMENT')).toBe(true);
        expect(isLegalTransition('BLOCKED', 'PENDING_BG_CLEARANCE')).toBe(true);
        expect(isLegalTransition('BLOCKED', 'PENDING_BG_REVIEW')).toBe(true);
        // Board ruling B5/B25: nothing clears a blocked review directly.
        expect(isLegalTransition('BLOCKED', 'ACTIVE')).toBe(false);
    });

    test('close only from the unpaid, long-idle steps — never active; blocked only by a household denial or archive; a clearance wait only by a denial or a refund', () => {
        for (const from of ['INTAKE', 'PENDING_EXTERNAL_ACTION', 'PENDING_BG_REVIEW', 'PENDING_PAYMENT', 'PENDING_RENEWAL'] as ProcessStatus[]) {
            expect(isLegalTransition(from, 'ARCHIVED')).toBe(true);
        }
        expect(isLegalTransition('ACTIVE', 'ARCHIVED')).toBe(false);
        expect(TRANSITIONS.filter((t) => t.from === 'PENDING_BG_CLEARANCE' && t.to === 'ARCHIVED').map((t) => t.event).sort()).toEqual(['closeHouseholdApplications', 'recordRefund']);
        expect(TRANSITIONS.filter((t) => t.from === 'BLOCKED' && t.to === 'ARCHIVED').map((t) => t.event).sort()).toEqual(['closeHouseholdApplications', 'recordRefund']);
    });

    test('a denial closes every unpaid open step; an archive every one but a clearance wait', () => {
        const closes = TRANSITIONS.filter((t) => t.event === 'closeHouseholdApplications');
        expect(closes.every((t) => t.to === 'ARCHIVED')).toBe(true);
        const stored = ALL_STATUSES.filter((s) => openProcess.has({ status: s }) && !DERIVED_ONLY_STATUSES.includes(s));
        expect(closes.map((t) => t.from).sort()).toEqual([...stored].sort());
        expect(stored.filter((s) => !(HOUSEHOLD_CLOSABLE_STATUSES as readonly string[]).includes(s))).toEqual(['PENDING_BG_CLEARANCE']);
    });

    test('reopen returns to every closable step and to the legacy closed-from steps — ARCHIVED is not sealed', () => {
        for (const to of ['INTAKE', 'PENDING_EXTERNAL_ACTION', 'PENDING_BG_REVIEW', 'PENDING_PAYMENT', 'PENDING_RENEWAL'] as ProcessStatus[]) {
            expect(isLegalTransition('ARCHIVED', to)).toBe(true);
        }
        for (const to of ['PENDING_BG_CLEARANCE', 'BLOCKED'] as ProcessStatus[]) {
            expect(TRANSITIONS.some((t) => t.from === 'ARCHIVED' && t.to === to && t.legacy)).toBe(true);
        }
        expect(isLegalTransition('ARCHIVED', 'ARCHIVED')).toBe(false);
    });

    test('record refund returns a paid clearance wait to payment', () => {
        expect(TRANSITIONS.some((t) => t.from === 'PENDING_BG_CLEARANCE' && t.to === 'PENDING_PAYMENT' && t.event === 'recordRefund')).toBe(true);
    });

    // Owner ruling 2026-11-07: a refund applies at every paid step that never became a
    // membership, and lands in that step unpaid; a rejection is never erased.
    test('record refund applies to every open step, keeps each in place but a clearance wait, and never unblocks', () => {
        for (const st of ALL_STATUSES.filter(isStoredStatus).filter((s) => openProcess.has({ status: s }))) {
            expect(refundLandsIn(st)).toBe(st === 'PENDING_BG_CLEARANCE' ? 'PENDING_PAYMENT' : st);
        }
        expect(refundLandsIn('ACTIVE')).toBeNull();
        expect(refundLandsIn('ARCHIVED')).toBeNull();
        const refunds = TRANSITIONS.filter((t) => t.event === 'recordRefund');
        expect(refunds.filter((t) => t.to !== 'ARCHIVED').map((t) => [t.from, t.to])).toEqual([['PENDING_BG_CLEARANCE', 'PENDING_PAYMENT']]);
        expect(refunds.some((t) => t.from === 'BLOCKED' && t.to !== 'ARCHIVED')).toBe(false);
    });

    test('a refund on a denied household closes the application from every refundable step', () => {
        const closes = TRANSITIONS.filter((t) => t.event === 'recordRefund' && t.to === 'ARCHIVED').map((t) => t.from);
        expect(closes.sort()).toEqual([...Object.keys(REFUND_LANDS_IN), 'PENDING_REFUND'].sort());
    });

    test('Record refund is offered on a paid row exactly where a refund lands somewhere', () => {
        for (const st of ALL_STATUSES) {
            expect(refundableApplication.has({ status: st, paidAt: true })).toBe(isStoredStatus(st) ? refundLandsIn(st) !== null : true);
            expect(refundableApplication.has({ status: st, paidAt: false })).toBe(false);
        }
        expect(refundableApplication.where).toEqual({ status: { in: [...openProcess.statuses] }, paidAt: { not: null } });
    });

    test('close takes the legacy RENEWAL_PENDING_BG too, and a denial or archive closes it, without a reopen edge back', () => {
        expect([...CLOSABLE_STATUSES].sort()).toEqual([...ARCHIVABLE_STATUSES, 'RENEWAL_PENDING_BG'].sort());
        expect([...HOUSEHOLD_CLOSABLE_STATUSES].sort()).toEqual([...CLOSABLE_STATUSES, 'BLOCKED'].sort());
        expect(TRANSITIONS.some((t) => t.from === 'RENEWAL_PENDING_BG' && t.to === 'ARCHIVED' && t.legacy)).toBe(true);
        expect(isLegalTransition('ARCHIVED', 'RENEWAL_PENDING_BG')).toBe(false);
    });

    // GUARD: the restore set and the transition table differ by one status on purpose.
    // RENEWAL_PENDING_BG is restorable (closed rows may hold it,
    // migration 20260806160000 backfills it) but declaring the edge would make an
    // unreachable status reachable and hide machineSpecs.ts's unreachable report.
    test('GUARD: the restore set is the closable set plus the legacy closed-from steps and status, and nothing else', () => {
        expect([...RESTORABLE_STATUSES].sort()).toEqual(
            [...ARCHIVABLE_STATUSES, ...LEGACY_REOPEN_STATUSES, ...LEGACY_STATUSES].sort(),
        );
        expect(RESTORABLE_STATUSES.has('RENEWAL_PENDING_BG')).toBe(true);
        expect(isLegalTransition('ARCHIVED', 'RENEWAL_PENDING_BG')).toBe(false);
    });

    test('rejects undeclared edges', () => {
        // The external advance always opens payment.
        expect(isLegalTransition('PENDING_EXTERNAL_ACTION', 'PENDING_BG_REVIEW')).toBe(false);
        expect(isLegalTransition('INTAKE', 'ACTIVE')).toBe(false);
        expect(isLegalTransition('ACTIVE', 'PENDING_PAYMENT')).toBe(false);
        expect(isLegalTransition('ARCHIVED', 'ACTIVE')).toBe(false);
    });

    test('the grant edge serves joining and renewing alike', () => {
        const edge = TRANSITIONS.find((t) => t.event === 'grantMembership');
        expect(edge).toMatchObject({ from: 'PENDING_PAYMENT', to: 'ACTIVE' });
        expect(edge?.kind).toBeUndefined();
    });
});

test('openProcess is every status but the finished and closed ones', () => {
    expect([...openProcess.statuses].sort()).toEqual(
        ALL_STATUSES.filter((st) => st !== 'ACTIVE' && st !== 'ARCHIVED').sort(),
    );
});

describe('a paid application owed a refund (PENDING_REFUND)', () => {
    test('is open, and is still the board\'s to refund', () => {
        expect(openProcess.has({ status: 'PENDING_REFUND' })).toBe(true);
        expect(refundableApplication.has({ status: 'PENDING_REFUND', paidAt: true })).toBe(true);
        expect(refundableApplication.where.status).toEqual({ in: expect.arrayContaining(['PENDING_REFUND']) });
    });

    test('lands by the step it is held at, never by a fixed step, and its refund closes it', () => {
        expect(isStoredStatus('PENDING_REFUND')).toBe(false);
        expect(Object.keys(REFUND_LANDS_IN)).not.toContain('PENDING_REFUND');
        expect(TRANSITIONS.filter((t) => t.from === 'PENDING_REFUND').map((t) => [t.to, t.event])).toEqual([['ARCHIVED', 'recordRefund']]);
    });

    test('a refund-owed renewal is under way', () => {
        expect(RENEWAL_UNDERWAY).toContain('PENDING_REFUND');
    });

    test('its paid order is swept for a payment basis', () => {
        expect(PAYMENT_BASIS_AUDITED_STATUSES).toContain('PENDING_REFUND');
    });

    test('the in-flight sets stay pinned to the stored indexes, which never hold it', () => {
        expect(IN_FLIGHT_INITIAL).not.toContain('PENDING_REFUND');
        expect(IN_FLIGHT_RENEWAL).not.toContain('PENDING_REFUND');
    });

    test('is never a step a reopen restores to', () => {
        expect(RESTORABLE_STATUSES.has('PENDING_REFUND')).toBe(false);
    });
});

describe('reachability', () => {
    test('flags the legacy RENEWAL_PENDING_BG and the derived-only statuses as unreachable', () => {
        const r = reachability(TRANSITIONS, ALL_STATUSES, INITIAL_STATES, ['ACTIVE', 'ARCHIVED']);
        expect(r.unreachable).toContain('RENEWAL_PENDING_BG');
        for (const s of DERIVED_ONLY_STATUSES) expect(r.unreachable).toContain(s);
        // every other status is reachable from an entry state
        for (const s of ALL_STATUSES) {
            if (s === 'RENEWAL_PENDING_BG' || DERIVED_ONLY_STATUSES.includes(s)) continue;
            expect(r.reachable).toContain(s);
        }
    });
});

// ── enum parity ──────────────────────────────────────────────────────────────

describe('enum parity with Prisma', () => {
    test('ProcessStatus union matches OrgMembershipProcessStatus keys', () => {
        expect(() => assertEnumParity(ALL_STATUSES, OrgMembershipProcessStatus, 'OrgMembershipProcessStatus')).not.toThrow();
    });
    test('ProcessKind union matches OrgMembershipProcessKind keys', () => {
        expect(() => assertEnumParity(ALL_KINDS, OrgMembershipProcessKind, 'OrgMembershipProcessKind')).not.toThrow();
    });
});

describe('asHouseholdProcess', () => {
    test('passes a household process through with its orgMembershipId', () => {
        const process = { id: 7, kind: 'RENEWAL' as const, orgMembershipId: 42, status: 'PENDING_RENEWAL' };
        expect(asHouseholdProcess(process)).toEqual(process);
    });
    test.each(['PERSON_BG', 'PERSON_AGREEMENT', 'KEY_VOLUNTEER_AGREEMENT'] as const)('throws for a %s process', (kind) => {
        expect(() => asHouseholdProcess({ id: 9, kind, orgMembershipId: null })).toThrow(`Membership process #9 (${kind}) has no household membership.`);
    });
});

describe('householdYear', () => {
    test("returns a household application's stored year", () => {
        expect(householdYear({ id: 7, kind: 'RENEWAL', membershipYear: 2026 })).toBe(2026);
    });
    test('throws for an application stored without one', () => {
        expect(() => householdYear({ id: 9, kind: 'INITIAL', membershipYear: null })).toThrow('Membership process #9 (INITIAL) has no membership year.');
    });
});
