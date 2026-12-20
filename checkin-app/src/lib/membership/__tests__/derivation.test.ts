import fs from 'fs';
import path from 'path';
import { DERIVATION, deriveStatus, derivedStatusSql, type Condition, type TrackRow } from '@/lib/membership/derivation';

const MIGRATION_SQL = path.join(__dirname, '../../../../prisma/migrations/20261218140200_derived_status_arm_order/migration.sql');
const SCHEMA = path.join(__dirname, '../../../../prisma/schema.prisma');

/** A column name as Postgres prints it: quoted only when it has a capital letter. */
const column = (name: string) => (name === name.toLowerCase() ? name : `"${name}"`);
const lit = (value: string, type: string) => `'${value}'::"${type}"`;

/** A condition as Postgres prints a stored expression: every comparison in parentheses. */
function printed(c: Condition): string {
    if ('set' in c) return `(${column(c.set)} IS NOT NULL)`;
    if ('unset' in c) return `(${column(c.unset)} IS NULL)`;
    if ('gate' in c) return `(${column('checkGate')} = ${lit(c.gate, 'CheckGate')})`;
    if ('notGate' in c) return `(${column('checkGate')} <> ${lit(c.notGate, 'CheckGate')})`;
    if ('kind' in c) {
        const kinds = c.kind.map((k) => lit(k, 'OrgMembershipProcessKind'));
        return kinds.length === 1 ? `(kind = ${kinds[0]})` : `(kind = ANY (ARRAY[${kinds.join(', ')}]))`;
    }
    if ('all' in c) return `(${c.all.map(printed).join(' AND ')})`;
    return `(${c.any.map(printed).join(' OR ')})`;
}

/** The rule table's expression as Postgres reports the generated column's definition. */
function asPostgresReportsIt(): string {
    const lines = DERIVATION.map((arm) => {
        const status = lit(arm.status, 'OrgMembershipProcessStatus');
        return arm.when === null ? `    ELSE ${status}` : `    WHEN ${printed(arm.when)} THEN ${status}`;
    });
    return ['', 'CASE', ...lines, 'END'].join('\n');
}

/** The string inside the schema's `dbgenerated("…")` for derivedStatus, unescaped. */
function schemaExpression(): string {
    const match = fs.readFileSync(SCHEMA, 'utf8').match(/derivedStatus\s+OrgMembershipProcessStatus\s+@default\(dbgenerated\("((?:[^"\\]|\\.)*)"\)\)/);
    if (!match) throw new Error('schema.prisma declares no dbgenerated default on derivedStatus');
    return match[1].replace(/\\(.)/g, (_all, ch: string) => (ch === 'n' ? '\n' : ch));
}

const unset: TrackRow = {
    kind: 'INITIAL',
    checkGate: 'NOT_STARTED',
    archivedAt: false,
    blockedAt: false,
    bgClearedAt: false,
    contractSignedAt: false,
    refundOwedAt: false,
    submittedAt: false,
    paidAt: false,
    activatedAt: false,
    paymentReversedAt: false,
};
const row = (fields: Partial<TrackRow>): TrackRow => ({ ...unset, ...fields });
const submitted = { submittedAt: true };

describe('the generated column', () => {
    it('is the expression the rule table emits', () => {
        expect(fs.readFileSync(MIGRATION_SQL, 'utf8')).toContain(`GENERATED ALWAYS AS (\n${derivedStatusSql()}\n) STORED NOT NULL;`);
    });

    it('is declared in the schema as Postgres reports it, so migrate diff finds no change', () => {
        expect(schemaExpression()).toBe(asPostgresReportsIt());
    });

    it('ends in one unconditional arm', () => {
        expect(DERIVATION.filter((arm) => arm.when === null)).toEqual([DERIVATION[DERIVATION.length - 1]]);
    });
});

describe('a household application', () => {
    it.each([
        ['an unsubmitted joining application', row({}), 'INTAKE'],
        ['an unconfirmed renewal', row({ kind: 'RENEWAL' }), 'PENDING_RENEWAL'],
        ['submitted and unsigned', row({ ...submitted, checkGate: 'UNDERWAY' }), 'PENDING_EXTERNAL_ACTION'],
        ['signed with no check started', row({ ...submitted, contractSignedAt: true }), 'PENDING_EXTERNAL_ACTION'],
        ['signed, check under way, unpaid', row({ ...submitted, contractSignedAt: true, checkGate: 'UNDERWAY' }), 'PENDING_PAYMENT'],
        ['signed, check cleared, unpaid', row({ ...submitted, contractSignedAt: true, checkGate: 'CLEARED' }), 'PENDING_PAYMENT'],
        ['paid and unsigned', row({ ...submitted, paidAt: true, checkGate: 'UNDERWAY' }), 'PENDING_EXTERNAL_ACTION'],
        ['paid, signed, check not cleared', row({ ...submitted, paidAt: true, contractSignedAt: true, checkGate: 'UNDERWAY' }), 'PENDING_BG_CLEARANCE'],
        ['paid, signed, check not started', row({ ...submitted, paidAt: true, contractSignedAt: true }), 'PENDING_BG_CLEARANCE'],
        ['paid, signed, check cleared', row({ ...submitted, paidAt: true, contractSignedAt: true, checkGate: 'CLEARED' }), 'ACTIVE'],
        ['paid, signed, cleared, on a reversed order', row({ ...submitted, paidAt: true, contractSignedAt: true, checkGate: 'CLEARED', paymentReversedAt: true }), 'PENDING_BG_CLEARANCE'],
        ['a reversed order no longer paying', row({ ...submitted, contractSignedAt: true, checkGate: 'CLEARED', paymentReversedAt: true }), 'PENDING_PAYMENT'],
        ['cleared before submitting', row({ paidAt: true, contractSignedAt: true, checkGate: 'CLEARED' }), 'INTAKE'],
        ['the household check blocked', row({ ...submitted, paidAt: true, contractSignedAt: true, checkGate: 'BLOCKED' }), 'BLOCKED'],
        ['a legacy block', row({ ...submitted, blockedAt: true, checkGate: 'CLEARED' }), 'BLOCKED'],
        ['a refund owed, even while blocked', row({ ...submitted, paidAt: true, refundOwedAt: true, checkGate: 'BLOCKED' }), 'PENDING_REFUND'],
        ['closed, even with a refund owed', row({ ...submitted, refundOwedAt: true, archivedAt: true }), 'ARCHIVED'],
        ['activated, whatever its gate says now', row({ ...submitted, paidAt: true, contractSignedAt: true, activatedAt: true, checkGate: 'NOT_STARTED' }), 'ACTIVE'],
        ['activated, even with its gate blocked or a reversal', row({ ...submitted, paidAt: true, contractSignedAt: true, activatedAt: true, checkGate: 'BLOCKED', paymentReversedAt: true }), 'ACTIVE'],
        ['activated and closed', row({ ...submitted, activatedAt: true, archivedAt: true }), 'ARCHIVED'],
    ] as const)('%s', (_label, r, status) => {
        expect(deriveStatus(r)).toBe(status);
    });
});

describe('a check review', () => {
    it.each([
        ['waiting', row({ kind: 'PERSON_BG' }), 'PENDING_BG_REVIEW'],
        ['cleared', row({ kind: 'PERSON_BG', bgClearedAt: true }), 'ACTIVE'],
        ['blocked, even with a clearance stamp', row({ kind: 'PERSON_BG', bgClearedAt: true, blockedAt: true }), 'BLOCKED'],
        ['closed', row({ kind: 'PERSON_BG', blockedAt: true, archivedAt: true }), 'ARCHIVED'],
        ['never paid or submitted, whatever the gate', row({ kind: 'PERSON_BG', paidAt: true, refundOwedAt: true, checkGate: 'BLOCKED' }), 'PENDING_BG_REVIEW'],
    ] as const)('%s', (_label, r, status) => {
        expect(deriveStatus(r)).toBe(status);
    });
});

describe('an agreement row', () => {
    it.each(['PERSON_AGREEMENT', 'KEY_VOLUNTEER_AGREEMENT', 'MEMBERSHIP_RESIGN'] as const)('%s is open until signed, then active, and closed once archived', (kind) => {
        expect(deriveStatus(row({ kind }))).toBe('PENDING_EXTERNAL_ACTION');
        expect(deriveStatus(row({ kind, contractSignedAt: true }))).toBe('ACTIVE');
        expect(deriveStatus(row({ kind, contractSignedAt: true, archivedAt: true }))).toBe('ARCHIVED');
    });
});
