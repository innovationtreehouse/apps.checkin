import fs from 'fs';
import path from 'path';
import { DERIVATION, deriveStatus, derivedStatusSql, type TrackRow } from '@/lib/membership/derivation';

const MIGRATION_SQL = path.join(__dirname, '../../../../prisma/migrations/20261215100100_application_tracks/migration.sql');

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
};
const row = (fields: Partial<TrackRow>): TrackRow => ({ ...unset, ...fields });
const submitted = { submittedAt: true };

describe('the generated column', () => {
    it('is the expression the rule table emits', () => {
        expect(fs.readFileSync(MIGRATION_SQL, 'utf8')).toContain(`GENERATED ALWAYS AS (\n${derivedStatusSql()}\n) STORED NOT NULL;`);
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
        ['paid and unsigned', row({ ...submitted, paidAt: true, checkGate: 'UNDERWAY' }), 'PENDING_EXTERNAL_ACTION'],
        ['paid, signed, check not cleared', row({ ...submitted, paidAt: true, contractSignedAt: true, checkGate: 'UNDERWAY' }), 'PENDING_BG_CLEARANCE'],
        ['paid, signed, check cleared', row({ ...submitted, paidAt: true, contractSignedAt: true, checkGate: 'CLEARED' }), 'ACTIVE'],
        ['cleared before submitting', row({ paidAt: true, contractSignedAt: true, checkGate: 'CLEARED' }), 'INTAKE'],
        ['the household check blocked', row({ ...submitted, paidAt: true, contractSignedAt: true, checkGate: 'BLOCKED' }), 'BLOCKED'],
        ['a legacy block', row({ ...submitted, blockedAt: true, checkGate: 'CLEARED' }), 'BLOCKED'],
        ['a refund owed, even while blocked', row({ ...submitted, paidAt: true, refundOwedAt: true, checkGate: 'BLOCKED' }), 'PENDING_REFUND'],
        ['closed, even with a refund owed', row({ ...submitted, refundOwedAt: true, archivedAt: true }), 'ARCHIVED'],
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
