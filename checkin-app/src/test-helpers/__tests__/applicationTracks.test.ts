import type { CheckGate } from '@/generated/prisma/client';
import { deriveStatus, type TrackColumn, type TrackRow } from '@/lib/membership/derivation';
import type { ProcessKind, ProcessStatus } from '@/lib/membership/lifecycle';
import { applicationTracks, type ApplicationTrackColumns } from '@/test-helpers/applicationTracks';

const STATUSES: Record<ProcessStatus, ProcessStatus> = {
    INTAKE: 'INTAKE',
    PENDING_EXTERNAL_ACTION: 'PENDING_EXTERNAL_ACTION',
    PENDING_BG_REVIEW: 'PENDING_BG_REVIEW',
    PENDING_PAYMENT: 'PENDING_PAYMENT',
    PENDING_BG_CLEARANCE: 'PENDING_BG_CLEARANCE',
    ACTIVE: 'ACTIVE',
    BLOCKED: 'BLOCKED',
    PENDING_RENEWAL: 'PENDING_RENEWAL',
    RENEWAL_PENDING_BG: 'RENEWAL_PENDING_BG',
    ARCHIVED: 'ARCHIVED',
    PENDING_REFUND: 'PENDING_REFUND',
};
const KINDS: Record<ProcessKind, ProcessKind> = {
    INITIAL: 'INITIAL',
    RENEWAL: 'RENEWAL',
    PERSON_BG: 'PERSON_BG',
    PERSON_AGREEMENT: 'PERSON_AGREEMENT',
    KEY_VOLUNTEER_AGREEMENT: 'KEY_VOLUNTEER_AGREEMENT',
    MEMBERSHIP_RESIGN: 'MEMBERSHIP_RESIGN',
};
const GATE_VALUES: Record<CheckGate, CheckGate> = { NOT_STARTED: 'NOT_STARTED', UNDERWAY: 'UNDERWAY', CLEARED: 'CLEARED', BLOCKED: 'BLOCKED' };
const COLUMN_VALUES: Record<TrackColumn, TrackColumn> = {
    archivedAt: 'archivedAt',
    blockedAt: 'blockedAt',
    bgClearedAt: 'bgClearedAt',
    contractSignedAt: 'contractSignedAt',
    refundOwedAt: 'refundOwedAt',
    submittedAt: 'submittedAt',
    paidAt: 'paidAt',
    activatedAt: 'activatedAt',
    paymentReversedAt: 'paymentReversedAt',
};
const GATES = Object.values(GATE_VALUES);
const COLUMNS = Object.values(COLUMN_VALUES);

/** Every row the columns and gate can describe, for one kind. */
function everyRow(kind: ProcessKind): TrackRow[] {
    const rows: TrackRow[] = [];
    for (let bits = 0; bits < 1 << COLUMNS.length; bits++) {
        for (const checkGate of GATES) {
            const row: TrackRow = { kind, checkGate, archivedAt: false, blockedAt: false, bgClearedAt: false, contractSignedAt: false, refundOwedAt: false, submittedAt: false, paidAt: false, activatedAt: false, paymentReversedAt: false };
            COLUMNS.forEach((column, i) => {
                row[column] = (bits & (1 << i)) !== 0;
            });
            rows.push(row);
        }
    }
    return rows;
}

/** The rows a fixture written with `tracks` can end up as: its columns fixed, every other column free. */
function rowsAfterWriting(kind: ProcessKind, tracks: ApplicationTrackColumns): TrackRow[] {
    return everyRow(kind).filter(
        (row) => (tracks.checkGate === undefined || row.checkGate === tracks.checkGate) && COLUMNS.every((column) => tracks[column] === undefined || row[column] === (tracks[column] !== null)),
    );
}

const derivable = (kind: ProcessKind) => new Set(everyRow(kind).map(deriveStatus));
const pairs = Object.values(KINDS).flatMap((kind) => Object.values(STATUSES).map((status) => [kind, status] as const));

describe('applicationTracks', () => {
    it.each(pairs)('%s at %s derives the status asked for, whatever the other columns hold, or is refused when nothing derives it', (kind, status) => {
        if (!derivable(kind).has(status)) {
            expect(() => applicationTracks(kind, status)).toThrow(`no ${kind} row derives ${status}`);
            return;
        }
        const tracks = applicationTracks(kind, status);
        expect(tracks.status).toBe(status);
        expect(new Set(rowsAfterWriting(kind, tracks).map(deriveStatus))).toEqual(new Set([status]));
    });

    it.each(pairs.flatMap(([kind, status]) => GATES.map((gate) => [kind, status, gate] as const)))('%s at %s with a %s gate derives the status or is refused', (kind, status, gate) => {
        let tracks: ApplicationTrackColumns;
        try {
            tracks = applicationTracks(kind, status, { gate });
        } catch {
            return;
        }
        expect(tracks.checkGate).toBe(gate);
        expect(new Set(rowsAfterWriting(kind, tracks).map(deriveStatus))).toEqual(new Set([status]));
    });

    it('takes every gate the household steps can wait at', () => {
        expect(applicationTracks('INITIAL', 'PENDING_EXTERNAL_ACTION', { gate: 'UNDERWAY' }).checkGate).toBe('UNDERWAY');
        expect(applicationTracks('INITIAL', 'PENDING_PAYMENT', { gate: 'CLEARED' }).checkGate).toBe('CLEARED');
        expect(applicationTracks('RENEWAL', 'PENDING_BG_CLEARANCE', { gate: 'NOT_STARTED' }).checkGate).toBe('NOT_STARTED');
        expect(() => applicationTracks('INITIAL', 'PENDING_PAYMENT', { gate: 'NOT_STARTED' })).toThrow('a NOT_STARTED gate does not derive PENDING_PAYMENT');
        expect(() => applicationTracks('PERSON_BG', 'ACTIVE', { gate: 'CLEARED' })).toThrow('takes no gate');
    });

    it('holds a household application at a legacy block whatever its gate', () => {
        const tracks = applicationTracks('RENEWAL', 'BLOCKED', { legacyBlock: true });
        expect(tracks.checkGate).toBeUndefined();
        expect(new Set(rowsAfterWriting('RENEWAL', tracks).map(deriveStatus))).toEqual(new Set(['BLOCKED']));
        expect(() => applicationTracks('PERSON_BG', 'BLOCKED', { legacyBlock: true })).toThrow('has no legacy block');
        expect(() => applicationTracks('INITIAL', 'PENDING_PAYMENT', { legacyBlock: true })).toThrow('a legacy block needs BLOCKED');
    });

    it('records the time it is given', () => {
        const at = new Date('2026-06-01T00:00:00Z');
        expect(applicationTracks('INITIAL', 'PENDING_BG_CLEARANCE', { at })).toMatchObject({ submittedAt: at, contractSignedAt: at, paidAt: at });
    });

    it("closes with the board's reason for the kind unless told another", () => {
        expect(applicationTracks('INITIAL', 'ARCHIVED').archivedReason).toBe('BOARD');
        expect(applicationTracks('PERSON_BG', 'ARCHIVED').archivedReason).toBe('REVIEW_CLOSED');
        expect(applicationTracks('PERSON_AGREEMENT', 'ARCHIVED').archivedReason).toBeNull();
        expect(applicationTracks('INITIAL', 'ARCHIVED', { reason: 'DENIAL' }).archivedReason).toBe('DENIAL');
        expect(() => applicationTracks('INITIAL', 'ACTIVE', { reason: 'DENIAL' })).toThrow('a close reason needs ARCHIVED');
    });
});
